'use strict';

/**
 * 处理论文原图下载、筛选、主分析插图定位与 Reader 图片预检。
 * 同时管理图片缓存、清单 HTTPS 净化、官方原图物化与服务端图片隔离。
 *
 * 从 scripts/deep-analyzer.js 内聚拆出，保持所有导出引用与判定行为完全一致。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cheerio = require('cheerio');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { ANALYSIS_CONFIG, ARXIV_CONFIG, CURRENT_DIR } = require('../config.js');
const { getBeijingISOString, writeFileAtomic } = require('../utils.js');
const {
    getArxivFetchDispatcher,
    safeImageLabel,
    parseContentLength,
    normalizeImageMime,
    sniffImageMime,
    isAllowedImageMime,
    readResponseBufferWithLimit,
    isRetryableImageStatus
} = require('./deep-arxiv-source-fetch.js');
const {
    escapeRegExp,
    findSectionBounds,
    isPublicNetworkPolicyConfigError,
    requestPinnedPublicHttps,
    fetchPublicImageResponse
} = require('./public-resource-probe.js');
const { isSupportedImageUrl } = require('./arxiv-html-structured-artifacts.js');

const {
    arxivFetchTimeoutMs: ARXIV_FETCH_TIMEOUT_MS,
    imageDownloadTimeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
    imageMaxBytes: IMAGE_MAX_BYTES,
    imageMaxBase64Chars: IMAGE_MAX_BASE64_CHARS,
    imageMaxCount: IMAGE_MAX_COUNT,
    imageInsertionMax: IMAGE_INSERTION_MAX = 4,
    imageTotalBase64Chars: IMAGE_TOTAL_BASE64_CHARS = IMAGE_MAX_BASE64_CHARS * IMAGE_MAX_COUNT
} = ANALYSIS_CONFIG;

const IMAGE_CACHE_DIR = path.join(CURRENT_DIR, 'image-cache');

const API_READER_FIGURE_MAX_BYTES = 16 * 1024 * 1024;

const API_READER_MODEL_IMAGE_MAX_DIMENSION = 2048;
const API_READER_MODEL_IMAGE_MAX_PIXELS = 4 * 1024 * 1024;
const API_READER_MODEL_IMAGE_SOURCE_MAX_PIXELS = 64 * 1024 * 1024;
const API_READER_MODEL_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const API_READER_MODEL_IMAGE_TOTAL_BYTES = 12 * 1024 * 1024;
// OpenAI Responses 网关总请求体（文本 + base64 图）在 ~4 MB 附近会直接返回终态 failed；
// 当全部附图的规范化总字节超过 2.2 MB（base64 ~2.93 MB）时，按图再压缩/适度降分辨率以保留全部绑定原图。
const API_READER_MODEL_IMAGE_GATEWAY_TOTAL_BYTES = 2200 * 1024;
const API_READER_MODEL_IMAGE_TOTAL_PIXELS = 16 * 1024 * 1024;
const API_READER_MODEL_IMAGE_TRANSFORM = 'decoded-white-background-fit-v2';
const ALLOWED_API_READER_MODEL_IMAGE_TRANSFORMS = new Set([
    'decoded-white-background-fit-jpeg-v1',
    API_READER_MODEL_IMAGE_TRANSFORM
]);
const API_READER_PROVIDER_IMAGE_EXCLUSION_CONTRACT = 'api-reader-provider-image-exclusion-v1';

function sanitizeTrustedArxivSvg(buffer) {
    const source = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || '');
    if (!/^\s*<svg\b/i.test(source)
        || Buffer.byteLength(source) > API_READER_FIGURE_MAX_BYTES) {
        throw new Error('论文 SVG 文件头或字节上限非法');
    }
    const $ = cheerio.load(source, { xmlMode: true });
    const svg = $('svg').first();
    if (!svg.length) throw new Error('论文 SVG 缺少根节点');
    svg.find('script, foreignObject, iframe, object, embed, audio, video').remove();
    svg.find('*').addBack().each((_, element) => {
        for (const attribute of Object.keys(element.attribs || {})) {
            const lower = attribute.toLowerCase();
            const value = String(element.attribs[attribute] || '').trim();
            if (lower.startsWith('on')
                || ((lower === 'href' || lower === 'xlink:href')
                    && value && !value.startsWith('#'))) {
                $(element).removeAttr(attribute);
            }
        }
    });
    const sanitized = $.xml(svg);
    if (!sanitized || /<script\b|<foreignObject\b|\son\w+=/i.test(sanitized)) {
        throw new Error('论文 SVG 清理后仍包含主动内容');
    }
    return Buffer.from(sanitized, 'utf8');
}

function prepareTrustedArxivFigureBuffer(buffer, declaredMediaType = '') {
    const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
    const declared = String(declaredMediaType || '').toLowerCase().split(';', 1)[0].trim();
    if (declared === 'image/svg+xml' || /^\s*<svg\b/i.test(raw.toString('utf8', 0, 256))) {
        return { buffer: sanitizeTrustedArxivSvg(raw), mediaType: 'image/svg+xml' };
    }
    const sniffed = sniffImageMime(raw);
    const rasterTypes = ['image/png', 'image/jpeg', 'image/webp'];
    if (!rasterTypes.includes(sniffed)) {
        throw new Error('论文图片文件头不是支持的 SVG/PNG/JPEG/WebP');
    }
    // arXiv 按文件扩展名给出 Content-Type；作者把 JPEG 存成 .png 时响应头会是 image/png。
    // 光栅图以文件魔数为准，非光栅声明与文件头不一致仍拒绝。
    if (declared && declared !== 'application/octet-stream' && declared !== sniffed
        && !rasterTypes.includes(declared)) {
        throw new Error(`论文图片声明类型与文件头不一致: ${declared} != ${sniffed}`);
    }
    return { buffer: raw, mediaType: sniffed };
}

function isPermanentApiReaderFigureFailure(error) {
    if (require('./reader-inline-svg').isUnsupportedDependencyFailure(error)) return true;
    if (error?.code === 'RESPONSE_TOO_LARGE') return true;
    const message = String(error?.message || '');
    const statusMatch = message.match(/(?:论文图\s+\d+|arXiv Figure)\s+download failed:\s+HTTP\s+(\d{3})/i)
        || message.match(/论文图\s+\d+\s+下载失败:\s+HTTP\s+(\d{3})/);
    if (statusMatch) {
        const status = Number.parseInt(statusMatch[1], 10);
        return status >= 400 && status < 500 && ![408, 425, 429].includes(status);
    }
    return /(?:exceeds limit|超过(?:字节|大小|尺寸|上限)|论文 SVG 文件头或字节上限非法|论文 SVG 缺少根节点|论文 SVG 清理后仍包含主动内容|论文图片文件头不是支持的|论文图片声明类型与文件头不一致|论文图\s+\d+\s+无法解码|论文图尺寸非法)/i.test(message);
}

async function materializeApiReaderFigures(figures, arxivId = '', options = {}) {
    if (!Array.isArray(figures) || figures.length === 0) return [];
    const conferenceContext = require('./conference-analysis-context.js').getConferenceAnalysisContext();
    if (conferenceContext) {
        const sourceDetails = require('./conference-analysis-context.js')
            .getConferenceAnalysisSource({ id: conferenceContext.paperId });
        if (sourceDetails.conferenceCapabilities?.fullText === 'weak') {
            throw new Error('当前会议 PDF 来源没有可独立引用的论文原图，无法准备插图');
        }
        const root = path.join(conferenceContext.executionDir, 'reader-assets');
        const inputProofOnly = options[READER_SAVED_REQUEST_INPUT_PROOF] === true;
        if (!inputProofOnly) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        const materialized = [];
        for (const figure of figures) {
            const matches = (sourceDetails.structuredArtifacts?.figures || []).filter(candidate => (
                candidate?.ordinal === figure.ordinal
                && candidate.images?.length === 1
                && candidate.images[0]?.url === figure.url
            ));
            if (inputProofOnly && matches.length !== 1) throw new Error('已保存请求的原图来源不唯一');
            const source = matches[0];
            const asset = source?.images?.[0]?.asset;
            if (!asset) continue;
            try {
                const raw = Buffer.from(String(asset.base64 || ''), 'base64');
                if (!raw.length || crypto.createHash('sha256').update(raw).digest('hex') !== asset.sha256) {
                    throw new Error(`会议论文图 ${figure.ordinal} 的源像素 SHA 不一致`);
                }
                const trusted = prepareTrustedArxivFigureBuffer(raw, asset.mediaType);
                const image = await loadImage(trusted.buffer);
                if (!image.width || !image.height) throw new Error(`会议论文图 ${figure.ordinal} 无法解码`);
                const dimensions = fitApiReaderFigureDimensions(image.width, image.height);
                const canvas = createCanvas(dimensions.canvasWidth, dimensions.canvasHeight);
                const context = canvas.getContext('2d');
                context.fillStyle = '#ffffff';
                context.fillRect(0, 0, dimensions.canvasWidth, dimensions.canvasHeight);
                context.drawImage(image, dimensions.offsetX, dimensions.offsetY,
                    dimensions.drawWidth, dimensions.drawHeight);
                const png = await canvas.encode('png');
                const assetSha256 = crypto.createHash('sha256').update(png).digest('hex');
                const filename = `figure-${figure.ordinal}-${assetSha256.slice(0, 16)}.png`;
                const cachePath = path.join(root, filename);
                if (inputProofOnly) {
                    if (fs.realpathSync(cachePath) !== path.resolve(cachePath)) {
                        throw new Error('已保存请求的原图缓存不能使用符号链接');
                    }
                    const original = require('./publication-file-primitives').readRegular(cachePath);
                    if (original.sha256 !== assetSha256 || !original.bytes.equals(png)) {
                        throw new Error('已保存请求的原图像素与认证来源的正常渲染不同');
                    }
                } else writeFileAtomic(cachePath, png);
                materialized.push({ ...figure, cachePath, assetFilename: filename,
                    assetMediaType: 'image/png', assetSha256, assetBytes: png.length,
                    assetWidth: dimensions.canvasWidth, assetHeight: dimensions.canvasHeight,
                    ...(inputProofOnly ? { rawBytes: png, originalSourceAssetSha256: asset.sha256,
                        sourceDomSha256: source.sourceDomSha256 } : { rawBytes: undefined }) });
            } catch (error) {
                if (inputProofOnly || !isPermanentApiReaderFigureFailure(error)) throw error;
                console.log(`    [deep] ⚠️  跳过没有取到原图像素的会议论文图 ${figure.ordinal}: ${error.message}`);
            }
        }
        return materialized;
    }
    const paperId = String(arxivId || '').trim().toLowerCase().replace(/v\d+$/i, '');
    if (!/^\d{4}\.\d{4,5}$/.test(paperId)) throw new Error('论文图缓存 paper ID 非法');
    const root = path.join(CURRENT_DIR, 'api-reader-assets', paperId);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const materialized = [];
    for (const figure of figures || []) {
        try {
            const response = await fetch(figure.url, {
                headers: { 'User-Agent': ARXIV_CONFIG.userAgent },
                signal: AbortSignal.timeout(ARXIV_FETCH_TIMEOUT_MS),
                dispatcher: getArxivFetchDispatcher()
            });
            if (!response.ok) throw new Error(`论文图 ${figure.ordinal} 下载失败: HTTP ${response.status}`);
            const raw = await readResponseBufferWithLimit(response, API_READER_FIGURE_MAX_BYTES);
            const trusted = prepareTrustedArxivFigureBuffer(raw, figure.mediaType);
            const image = await loadImage(trusted.buffer);
            if (!image.width || !image.height) throw new Error(`论文图 ${figure.ordinal} 无法解码`);
            const dimensions = fitApiReaderFigureDimensions(image.width, image.height);
            const canvas = createCanvas(dimensions.canvasWidth, dimensions.canvasHeight);
            const context = canvas.getContext('2d');
            context.fillStyle = '#ffffff';
            context.fillRect(0, 0, dimensions.canvasWidth, dimensions.canvasHeight);
            context.drawImage(
                image,
                dimensions.offsetX,
                dimensions.offsetY,
                dimensions.drawWidth,
                dimensions.drawHeight
            );
            const png = await canvas.encode('png');
            const assetSha256 = crypto.createHash('sha256').update(png).digest('hex');
            const filename = `figure-${figure.ordinal}-${assetSha256.slice(0, 16)}.png`;
            const cachePath = path.join(root, filename);
            writeFileAtomic(cachePath, png);
            materialized.push({
                ...figure,
                cachePath,
                assetFilename: filename,
                assetMediaType: 'image/png',
                assetSha256,
                assetBytes: png.length,
                assetWidth: dimensions.canvasWidth,
                assetHeight: dimensions.canvasHeight
            });
        } catch (error) {
            if (!isPermanentApiReaderFigureFailure(error)) throw error;
            console.log(`    [deep] ⚠️  跳过没有取到原图像素的论文图 ${figure.ordinal}: ${error.message}`);
        }
    }
    return materialized;
}

function fitApiReaderFigureDimensions(sourceWidth, sourceHeight) {
    const width = Number(sourceWidth);
    const height = Number(sourceHeight);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw new Error('论文图尺寸非法');
    }
    let drawWidth = Math.max(1200, Math.min(1800, Math.round(width * 3)));
    let drawHeight = Math.max(1, Math.round(drawWidth * height / width));
    if (drawHeight > 4096) {
        const scale = 4096 / drawHeight;
        drawWidth = Math.max(1, Math.round(drawWidth * scale));
        drawHeight = 4096;
    }
    const canvasWidth = Math.max(600, Math.min(4096, drawWidth));
    const canvasHeight = Math.max(200, Math.min(4096, drawHeight));
    return {
        canvasWidth,
        canvasHeight,
        drawWidth: Math.min(drawWidth, canvasWidth),
        drawHeight: Math.min(drawHeight, canvasHeight),
        offsetX: Math.max(0, Math.floor((canvasWidth - drawWidth) / 2)),
        offsetY: Math.max(0, Math.floor((canvasHeight - drawHeight) / 2))
    };
}

const READER_SAVED_REQUEST_INPUT_PROOF = Symbol('reader-saved-request-input-proof');

// 历史全新重写的图片证据有意不走 data/current/image-cache。生命周期归调用方，落在操作
// 系统临时目录里，当前这次 Reader 调用结束之后必须删掉。
async function fetchArxivFigureBytesUncached(rawUrl) {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'arxiv.org' || parsed.port
        || parsed.username || parsed.password || parsed.search || parsed.hash
        || !parsed.pathname.startsWith('/html/')) {
        throw new Error('Historical arXiv Figure fetch requires a direct official arXiv HTML HTTPS URL');
    }
    const { sharedArxivOriginGate } = require('./arxiv-origin-gate.js');
    const response = await sharedArxivOriginGate.run(() => fetch(parsed.toString(), {
        headers: { 'User-Agent': ARXIV_CONFIG.userAgent },
        signal: AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS),
        dispatcher: getArxivFetchDispatcher()
    }));
    if (!response.ok) {
        if (response.status === 429 || response.status === 403) {
            sharedArxivOriginGate.recordRateLimitResponse(response.headers, 8000);
        }
        throw new Error(`arXiv Figure download failed: HTTP ${response.status}`);
    }
    const lengthHeader = String(response.headers.get('content-length') || '').trim();
    const contentLength = /^\d+$/.test(lengthHeader) ? parseContentLength(lengthHeader) : null;
    if (contentLength !== null && IMAGE_MAX_BYTES > 0 && contentLength > IMAGE_MAX_BYTES) {
        try { await response.body?.cancel(); } catch (_) { /* Preserve the size rejection if cancellation fails. */ }
        const error = new Error(`response body ${(contentLength / 1024 / 1024).toFixed(1)}MB exceeds limit`);
        error.code = 'RESPONSE_TOO_LARGE';
        throw error;
    }
    const raw = await readResponseBufferWithLimit(response, IMAGE_MAX_BYTES);
    const trusted = prepareTrustedArxivFigureBuffer(raw, response.headers.get('content-type') || '');
    return { bytes: trusted.buffer, mediaType: trusted.mediaType };
}

/**
 * 下载图片并转为 base64
 */
function imageCachePaths(imageUrl) {
    const key = crypto.createHash('sha256').update(String(imageUrl)).digest('hex');
    return {
        data: path.join(IMAGE_CACHE_DIR, `${key}.bin`),
        meta: path.join(IMAGE_CACHE_DIR, `${key}.json`)
    };
}

async function readCachedImage(imageUrl, maxBytes) {
    const cache = imageCachePaths(imageUrl);
    try {
        const [buffer, rawMeta] = await Promise.all([
            fs.promises.readFile(cache.data),
            fs.promises.readFile(cache.meta, 'utf8')
        ]);
        const meta = JSON.parse(rawMeta);
        if (meta.url !== imageUrl || (maxBytes > 0 && buffer.length > maxBytes)) return null;
        const mime = sniffImageMime(buffer);
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
        if (!isAllowedImageMime(mime) || mime !== meta.mime || meta.bytes !== buffer.length || meta.sha256 !== sha256) return null;
        return { base64: buffer.toString('base64'), mime, sha256, cacheHit: true };
    } catch (e) {
        return null;
    }
}

async function writeCachedImage(imageUrl, buffer, mime) {
    const cache = imageCachePaths(imageUrl);
    const suffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const dataTemp = `${cache.data}.${suffix}.tmp`;
    const metaTemp = `${cache.meta}.${suffix}.tmp`;
    try {
        await fs.promises.mkdir(IMAGE_CACHE_DIR, { recursive: true });
        await Promise.all([
            fs.promises.writeFile(dataTemp, buffer),
            fs.promises.writeFile(metaTemp, JSON.stringify({
                url: imageUrl,
                mime,
                bytes: buffer.length,
                sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
                savedAt: getBeijingISOString()
            }))
        ]);
        await fs.promises.rename(dataTemp, cache.data);
        await fs.promises.rename(metaTemp, cache.meta);
    } catch (e) {
        await Promise.allSettled([fs.promises.unlink(dataTemp), fs.promises.unlink(metaTemp)]);
    }
}

const imageDownloadPromises = new Map();

async function downloadImageBase64Uncached(imageUrl, maxRetries = 5, maxBytes = IMAGE_MAX_BYTES, requestImpl = requestPinnedPublicHttps) {
    if (!isSupportedImageUrl(imageUrl)) {
        console.log(`    [deep] 跳过不支持的图片: ${safeImageLabel(imageUrl)}`);
        return { failureType: 'permanent_reject', reason: 'unsupported_url' };
    }

    const fileName = safeImageLabel(imageUrl);
    const cached = await readCachedImage(imageUrl, maxBytes);
    if (cached) {
        console.log(`    [deep] 图片缓存命中 ${fileName}`);
        return cached;
    }
    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const response = await fetchPublicImageResponse(imageUrl, 5, requestImpl);
            if (!response.ok) {
                if (!isRetryableImageStatus(response.status)) {
                    console.log(`    [deep] 下载图片 ${fileName} 永久失败: HTTP ${response.status}，不重试`);
                    return { failureType: 'permanent_reject', reason: `http_${response.status}` };
                }
                if (attempt < maxRetries) {
                    console.log(`    [deep] 下载图片 ${fileName} HTTP ${response.status}，${(attempt + 1) * 2}s 后重试...`);
                    await new Promise(r => setTimeout(r, (attempt + 1) * 2000));
                    continue;
                }
                console.log(`    [deep] 下载图片 ${fileName} 失败: HTTP ${response.status}`);
                return { failureType: 'transient_failure', reason: `http_${response.status}` };
            }

            const headerMime = normalizeImageMime(response.headers.get('content-type'));
            if (headerMime && !isAllowedImageMime(headerMime) && headerMime !== 'application/octet-stream') {
                console.log(`    [deep] 跳过图片 ${fileName}: Content-Type=${headerMime}`);
                return { failureType: 'permanent_reject', reason: `content_type_${headerMime}` };
            }

            const contentLength = parseContentLength(response.headers.get('content-length'));
            if (contentLength !== null && maxBytes > 0 && contentLength > maxBytes) {
                console.log(`    [deep] 跳过图片 ${fileName}: Content-Length ${(contentLength / 1024 / 1024).toFixed(1)}MB 超过限制`);
                return { failureType: 'permanent_reject', reason: 'content_length_exceeded' };
            }

            const buffer = await readResponseBufferWithLimit(response, maxBytes);

            const sniffedMime = sniffImageMime(buffer);
            if (!isAllowedImageMime(sniffedMime)) {
                console.log(`    [deep] 跳过图片 ${fileName}: 文件头不是支持的 PNG/JPEG/WebP`);
                return { failureType: 'permanent_reject', reason: 'unsupported_magic' };
            }

            await writeCachedImage(imageUrl, buffer, sniffedMime);
            return {
                base64: buffer.toString('base64'),
                mime: sniffedMime,
                sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
                cacheHit: false
            };
        } catch (e) {
            if (e.code === 'PROXY_CONFIG_ERROR' || isPublicNetworkPolicyConfigError(e)) throw e;
            lastError = e.message;
            if (/exceeds limit/i.test(e.message)) {
                console.log(`    [deep] 跳过图片 ${fileName}: ${e.message}`);
                return { failureType: 'permanent_reject', reason: 'body_size_exceeded' };
            }
            if (/非公网|localhost|不支持的公网 URL 协议|任意公网资源只允许 HTTPS|用户名或密码|重定向超过|重定向.*缺少 Location/i.test(e.message)) {
                console.log(`    [deep] 跳过图片 ${fileName}: ${e.message}`);
                return { failureType: 'permanent_reject', reason: e.message };
            }
            if (attempt < maxRetries) {
                console.log(`    [deep] 下载图片 ${fileName} 失败 (${e.message})，${(attempt + 1) * 2}s 后重试...`);
                await new Promise(r => setTimeout(r, (attempt + 1) * 2000));
            }
        }
    }
    console.log(`    [deep] 下载图片 ${fileName} 最终失败: ${lastError}`);
    return { failureType: 'transient_failure', reason: lastError || 'unknown_error' };
}

async function downloadImageBase64Detailed(imageUrl, maxRetries = 5, maxBytes = IMAGE_MAX_BYTES, requestImpl = requestPinnedPublicHttps) {
    const key = `${imageUrl}\n${maxBytes}`;
    if (!imageDownloadPromises.has(key)) {
        const promise = downloadImageBase64Uncached(imageUrl, maxRetries, maxBytes, requestImpl)
            .finally(() => imageDownloadPromises.delete(key));
        imageDownloadPromises.set(key, promise);
    }
    return imageDownloadPromises.get(key);
}

async function downloadImageBase64(imageUrl, maxRetries = 5, maxBytes = IMAGE_MAX_BYTES, requestImpl = requestPinnedPublicHttps) {
    const result = await downloadImageBase64Detailed(imageUrl, maxRetries, maxBytes, requestImpl);
    return result?.base64 ? result : null;
}

/**
 * 串行下载图片（避免并发导致 arxiv 限流）
 * @param {string[]} imageUrls - 图片 URL 列表
 * @param {number} maxCount - 最大下载数量
 * @param {number} maxBase64Chars - 单张 base64 字符数上限
 * @param {number} maxTotalBase64Chars - 所有图片 base64 字符数上限
 * @returns {Promise<Array<{url: string, base64: string, mime: string}>>}
 */
async function downloadImagesSerial(imageUrls, maxCount, maxBase64Chars, maxTotalBase64Chars = IMAGE_TOTAL_BASE64_CHARS, options = {}) {
    const downloadDetailed = options.downloadImageDetailed || downloadImageBase64Detailed;
    if (typeof downloadDetailed !== 'function') throw new Error('图片下载器必须是函数');
    const results = [];
    const outcomes = [];
    let totalBase64Chars = 0;
    // 去重避免同一 URL 下载多次
    const uniqueUrls = [...new Set(imageUrls)];

    for (const url of uniqueUrls) {
        if (results.length >= maxCount) break;
        if (maxTotalBase64Chars > 0 && totalBase64Chars >= maxTotalBase64Chars) {
            console.log(`    [deep] 图片总 payload 已达上限 ${(maxTotalBase64Chars / 1024).toFixed(1)}KB，停止下载更多图片`);
            outcomes.push(...uniqueUrls.slice(uniqueUrls.indexOf(url)).map(skippedUrl => ({
                url: skippedUrl,
                status: 'budget_skipped',
                reason: 'total_payload_limit'
            })));
            break;
        }
        try {
            const image = await downloadDetailed(url, 5, IMAGE_MAX_BYTES);
            if (image?.base64 && image.base64.length < maxBase64Chars) {
                if (maxTotalBase64Chars > 0 && totalBase64Chars + image.base64.length > maxTotalBase64Chars) {
                    console.log(`    [deep] 跳过图片 ${safeImageLabel(url)}: 加入后总 base64 ${((totalBase64Chars + image.base64.length) / 1024).toFixed(1)}KB 超过上限`);
                    outcomes.push({ url, status: 'budget_skipped', reason: 'total_payload_limit' });
                    continue;
                }
                totalBase64Chars += image.base64.length;
                console.log(`    [deep] 下载图片 ${safeImageLabel(url)}: ${(image.base64.length / 1024).toFixed(1)}KB, ${image.mime}${image.cacheHit ? ', cache=hit' : ''}`);
                results.push({ url, base64: image.base64, mime: image.mime, sha256: image.sha256, cacheHit: Boolean(image.cacheHit) });
                outcomes.push({ url, status: 'downloaded', cacheHit: Boolean(image.cacheHit) });
            } else if (image?.base64) {
                console.log(`    [deep] 跳过图片 ${safeImageLabel(url)}: base64 ${(image.base64.length / 1024).toFixed(1)}KB 超过限制`);
                outcomes.push({ url, status: 'permanent_reject', reason: 'base64_limit' });
            } else {
                outcomes.push({ url, status: image?.failureType || 'transient_failure', reason: image?.reason || 'unknown_error' });
            }
        } catch (e) {
            if (e.code === 'PROXY_CONFIG_ERROR' || isPublicNetworkPolicyConfigError(e)) throw e;
            // 历史直接运行会提供一个临时下载器，它那套受信任的 arXiv 字节校验器遇到
            // 永久性失败就抛错（比如声明是 JPEG，文件头却是 PNG）。这种明确报错停止的
            // 拒绝要保留成候选项的终态结果；传输错误仍可重试，属于临时问题。
            outcomes.push({
                url,
                status: isPermanentApiReaderFigureFailure(e)
                    ? 'permanent_reject'
                    : 'transient_failure',
                reason: e.message
            });
        }
    }

    Object.defineProperty(results, 'outcomes', { value: outcomes, enumerable: false });
    return results;
}

function scoreImageCandidate(info, index) {
    const text = `${info.url || ''} ${info.caption || ''}`.toLowerCase();
    let score = 0;
    const strong = [
        'architecture', 'framework', 'overview', 'pipeline', 'method', 'model',
        'spectrogram', 'waveform', 'mel', 'audio', 'speech', 'music',
        'result', 'results', 'comparison', 'ablation', 'analysis', 'evaluation',
        'table', 'benchmark', 'performance', 'visualization',
        '架构', '框架', '流程', '模型', '模块', '方法', '系统',
        '语谱', '频谱', '波形', '音频', '语音', '音乐',
        '结果', '对比', '消融', '实验', '评估', '性能', '可视化'
    ];
    const weak = ['fig', 'figure', '图'];
    const negative = ['logo', 'favicon', 'icon', 'author', 'portrait', 'license', 'qr', '二维码'];

    for (const kw of strong) {
        if (text.includes(kw)) score += 3;
    }
    for (const kw of weak) {
        if (text.includes(kw)) score += 1;
    }
    for (const kw of negative) {
        if (text.includes(kw)) score -= 8;
    }
    if (info.caption && info.caption.length > 20) score += 2;
    // 论文前几张图通常是 overview/architecture，给一点顺序先验。
    score += Math.max(0, 6 - index);
    return score;
}

function selectImageCandidates(imageInfos, maxCount) {
    if (!Array.isArray(imageInfos) || imageInfos.length === 0) return [];
    const seen = new Set();
    const unique = [];
    for (const [index, info] of imageInfos.entries()) {
        if (!info || !info.url || seen.has(info.url)) continue;
        if (!isSupportedImageUrl(info.url)) continue;
        let parsedUrl;
        try {
            parsedUrl = new URL(info.url);
        } catch (_error) {
            continue;
        }
        const candidateText = `${info.caption || ''} ${info.alt || ''}`.toLowerCase();
        const isArxivChrome = /(^|\.)arxiv\.org$/i.test(parsedUrl.hostname)
            && (/^\/static\//i.test(parsedUrl.pathname) || /\/images\/funders\//i.test(parsedUrl.pathname));
        const isFundingAsset = /\b(funder|funding|sponsor|sponsorship)\b/i.test(candidateText)
            || /\bfoundation\s+(?:logo|mark)\b/i.test(candidateText)
            || /\b(?:simons|schmidt)\s+foundation\b/i.test(candidateText);
        if (isArxivChrome || isFundingAsset) continue;
        seen.add(info.url);
        const sourceOrder = Number.isInteger(info.sourceOrder) ? info.sourceOrder : index;
        unique.push({
            ...info,
            sourceOrder,
            candidateScore: scoreImageCandidate(info, sourceOrder)
        });
    }
    return unique
        .sort((a, b) => b.candidateScore - a.candidateScore || a.sourceOrder - b.sourceOrder)
        .slice(0, Math.max(0, maxCount));
}

function normalizeImageInfos(input) {
    if (!Array.isArray(input)) return [];
    return input.map(item => {
        if (!item) return null;
        if (typeof item === 'string') return { url: item.trim(), caption: '' };
        if (typeof item === 'object' && item.url) {
            const normalized = {
                url: String(item.url).trim(),
                caption: item.caption || item.alt || item.description || ''
            };
            for (const key of ['figureNumber', 'sourceSection', 'sourceType']) {
                if (item[key]) normalized[key] = String(item[key]);
            }
            for (const key of ['cachePath', 'mime', 'sha256']) {
                if (item[key]) normalized[key] = String(item[key]);
            }
            if (typeof item.cacheHit === 'boolean') normalized.cacheHit = item.cacheHit;
            if (Number.isInteger(item.sourceOrder)) normalized.sourceOrder = item.sourceOrder;
            if (Number.isFinite(item.candidateScore)) normalized.candidateScore = item.candidateScore;
            else if (Number.isFinite(item.score)) normalized.candidateScore = item.score;
            return normalized;
        }
        return null;
    }).filter(info => info && info.url && isSupportedImageUrl(info.url));
}

function sanitizeImageManifestRecords(input) {
    if (!Array.isArray(input)) return [];
    const recordsByUrl = new Map();
    for (const item of input) {
        if (!item) continue;
        const rawUrl = typeof item === 'string' ? item : item.url;
        const url = String(rawUrl || '').trim();
        if (!isSupportedImageUrl(url)) continue;
        const record = typeof item === 'string' ? { url } : { ...item, url };
        const existing = recordsByUrl.get(url);
        if (!existing) {
            recordsByUrl.set(url, record);
            continue;
        }
        const merged = { ...existing, ...record, url };
        for (const key of ['caption', 'alt', 'description', 'cachePath', 'mime', 'sha256']) {
            if (!record[key] && existing[key]) merged[key] = existing[key];
        }
        recordsByUrl.set(url, merged);
    }
    return [...recordsByUrl.values()];
}

function sanitizeSelectedImageUrls(input) {
    if (!Array.isArray(input)) return [];
    return [...new Set(input
        .map(item => String(typeof item === 'string' ? item : item?.url || '').trim())
        .filter(isSupportedImageUrl))];
}

function sanitizeImageManifestHttpsOnly(manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
    const selectedEntries = Array.isArray(manifest.selected) ? manifest.selected : [];
    const candidates = sanitizeImageManifestRecords([
        ...(Array.isArray(manifest.candidates) ? manifest.candidates : []),
        ...selectedEntries
    ]);
    return {
        ...manifest,
        candidates,
        downloaded: sanitizeImageManifestRecords(manifest.downloaded),
        downloadOutcomes: sanitizeImageManifestRecords(manifest.downloadOutcomes),
        selected: sanitizeSelectedImageUrls(selectedEntries)
    };
}

function sanitizeImageManifestInPlace(manifest) {
    const sanitized = sanitizeImageManifestHttpsOnly(manifest);
    if (!sanitized) return null;
    for (const key of Object.keys(manifest)) delete manifest[key];
    Object.assign(manifest, sanitized);
    return manifest;
}

function sanitizePaperImageRecovery(paper) {
    if (!paper || typeof paper !== 'object') return paper;
    for (const key of ['analysisRecoveryImageManifest', 'imageManifest']) {
        if (!paper[key]) continue;
        const sanitized = sanitizeImageManifestHttpsOnly(paper[key]);
        if (sanitized) paper[key] = sanitized;
        else delete paper[key];
    }
    for (const key of ['imageUrls', 'allImageUrls']) {
        if (!Array.isArray(paper[key])) continue;
        paper[key] = paper[key].flatMap(item => {
            const sanitized = sanitizeImageManifestRecords([item]);
            if (sanitized.length === 0) return [];
            return [typeof item === 'string' ? sanitized[0].url : sanitized[0]];
        });
    }
    if (Array.isArray(paper.selectedImageUrls)) {
        paper.selectedImageUrls = sanitizeSelectedImageUrls(paper.selectedImageUrls);
    }
    return paper;
}

function imageUrlBasename(value) {
    try {
        return decodeURIComponent(new URL(value).pathname.split('/').filter(Boolean).pop() || '').toLowerCase();
    } catch (e) {
        return '';
    }
}

function mergeImageInfoMetadata(primary, supplemental) {
    const normalizedPrimary = normalizeImageInfos(primary);
    const normalizedSupplemental = normalizeImageInfos(supplemental);
    const byUrl = new Map(normalizedSupplemental.map(info => [info.url, info]));
    const basenameCounts = new Map();
    const byBasename = new Map();
    for (const info of normalizedSupplemental) {
        const basename = imageUrlBasename(info.url);
        if (!basename) continue;
        basenameCounts.set(basename, (basenameCounts.get(basename) || 0) + 1);
        byBasename.set(basename, info);
    }
    const merged = normalizedPrimary.map(info => {
        const basename = imageUrlBasename(info.url);
        const match = byUrl.get(info.url)
            || (basename && basenameCounts.get(basename) === 1 ? byBasename.get(basename) : null);
        if (!match) return info;
        return {
            ...match,
            ...info,
            caption: info.caption || match.caption || '',
            sourceOrder: Number.isInteger(info.sourceOrder) ? info.sourceOrder : match.sourceOrder
        };
    });
    const seen = new Set(merged.map(info => info.url));
    for (const info of normalizedSupplemental) {
        if (!seen.has(info.url)) merged.push(info);
    }
    return merged;
}

/**
 * 构造图片消息块
 */
function buildImageContent(imageUrl, base64, detectedMime = '') {
    if (base64) {
        const lower = imageUrl.toLowerCase().split('?')[0];
        let mime = isAllowedImageMime(detectedMime) ? detectedMime : 'image/png';
        if (!detectedMime && imageUrl.startsWith('data:image/svg+xml')) {
            mime = 'image/svg+xml';
        } else if (!detectedMime && (lower.endsWith('.jpg') || lower.endsWith('.jpeg'))) {
            mime = 'image/jpeg';
        } else if (!detectedMime && lower.endsWith('.svg')) {
            mime = 'image/svg+xml';
        } else if (!detectedMime && lower.endsWith('.webp')) {
            mime = 'image/webp';
        }
        return {
            type: 'image_url',
            image_url: { url: `data:${mime};base64,${base64}` }
        };
    }
    return {
        type: 'image_url',
        image_url: { url: imageUrl }
    };
}

/**
 * Reader 的每张图片都在组装请求之前本地解码，再从这批确切的像素生成一张有大小上限、
 * 白底的 JPEG。来源 SHA 和请求负载 SHA 都会保留；输入解不开时，不会替换成别的像素或
 * URL。
 */
function isValidBase64(value) {
    return typeof value === 'string' && value.length % 4 === 0 && /^[A-Za-z0-9+/]*(?:==|=)?$/.test(value);
}

function modelImageSourceBytes(image) {
    if (image?.rawBytes !== undefined) return Buffer.from(image.rawBytes);
    const encoded = String(image?.base64 || '');
    if (!encoded || !isValidBase64(encoded)) {
        const error = new Error('图片 base64 为空或不规范');
        error.code = 'READER_IMAGE_SOURCE_INTEGRITY';
        error.retryable = false;
        throw error;
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) {
        const error = new Error('图片 base64 不可精确重放');
        error.code = 'READER_IMAGE_SOURCE_INTEGRITY';
        error.retryable = false;
        throw error;
    }
    return bytes;
}

async function prepareApiReaderModelImagePayload(image) {
    const { createCanvas, loadImage } = require('@napi-rs/canvas');
    const source = modelImageSourceBytes(image);
    if (source.length === 0 || source.length > API_READER_FIGURE_MAX_BYTES) {
        const error = new Error('Reader 图片源字节为空或超限');
        error.code = 'READER_IMAGE_SOURCE_INTEGRITY';
        error.retryable = false;
        throw error;
    }
    const sourceSha256 = crypto.createHash('sha256').update(source).digest('hex');
    const declaredSha256 = image?.assetSha256 || image?.sha256;
    if (declaredSha256 && declaredSha256 !== sourceSha256) {
        const error = new Error('Reader 图片源字节与声明 SHA 不一致');
        error.code = 'READER_IMAGE_SOURCE_INTEGRITY';
        error.retryable = false;
        throw error;
    }
    let decoded;
    try { decoded = await loadImage(source); }
    catch (cause) {
        const error = new Error(`Reader 图片无法真实解码: ${String(cause?.message || cause).slice(0, 300)}`);
        error.code = 'READER_IMAGE_PREFLIGHT_REJECTED';
        error.sourceSha256 = sourceSha256; error.sourceBytes = source.length;
        throw error;
    }
    const sourceWidth = Number(decoded.width); const sourceHeight = Number(decoded.height);
    const sourcePixels = sourceWidth * sourceHeight;
    if (!Number.isSafeInteger(sourceWidth) || !Number.isSafeInteger(sourceHeight)
        || sourceWidth < 1 || sourceHeight < 1 || !Number.isSafeInteger(sourcePixels)
        || sourcePixels > API_READER_MODEL_IMAGE_SOURCE_MAX_PIXELS) {
        const error = new Error(`Reader 图片解码尺寸超出安全上限: ${sourceWidth}x${sourceHeight}`);
        error.code = 'READER_IMAGE_PREFLIGHT_REJECTED';
        error.sourceSha256 = sourceSha256; error.sourceBytes = source.length;
        error.sourceWidth = sourceWidth; error.sourceHeight = sourceHeight;
        throw error;
    }
    const scale = Math.min(1, API_READER_MODEL_IMAGE_MAX_DIMENSION / sourceWidth,
        API_READER_MODEL_IMAGE_MAX_DIMENSION / sourceHeight,
        Math.sqrt(API_READER_MODEL_IMAGE_MAX_PIXELS / sourcePixels));
    let width = Math.max(1, Math.floor(sourceWidth * scale));
    let height = Math.max(1, Math.floor(sourceHeight * scale));
    const preferLosslessPng = Boolean(image?.inlineSvgSourceSha256 || image?.pdfCropSourceSha256);
    let encoded = null;
    let encodedMime = 'image/jpeg';
    if (preferLosslessPng) {
        const canvas = createCanvas(width, height); const context = canvas.getContext('2d');
        context.fillStyle = '#ffffff'; context.fillRect(0, 0, width, height);
        context.drawImage(decoded, 0, 0, width, height);
        const pngCandidate = canvas.toBuffer('image/png');
        if (pngCandidate.length <= API_READER_MODEL_IMAGE_MAX_BYTES) {
            encoded = pngCandidate;
            encodedMime = 'image/png';
        }
    }
    if (!encoded) {
        for (let pass = 0; pass < 4; pass += 1) {
            const canvas = createCanvas(width, height); const context = canvas.getContext('2d');
            context.fillStyle = '#ffffff'; context.fillRect(0, 0, width, height);
            context.drawImage(decoded, 0, 0, width, height);
            encoded = canvas.toBuffer('image/jpeg', Math.max(65, 95 - pass * 10));
            encodedMime = 'image/jpeg';
            if (encoded.length <= API_READER_MODEL_IMAGE_MAX_BYTES) break;
            width = Math.max(1, Math.floor(width * 0.8)); height = Math.max(1, Math.floor(height * 0.8));
        }
    }
    if (!encoded || encoded.length > API_READER_MODEL_IMAGE_MAX_BYTES) {
        const error = new Error(`Reader 图片规范化后仍超出字节上限: ${encoded?.length || 0}`);
        error.code = 'READER_IMAGE_PREFLIGHT_REJECTED';
        error.sourceSha256 = sourceSha256; error.sourceBytes = source.length;
        error.sourceWidth = sourceWidth; error.sourceHeight = sourceHeight;
        throw error;
    }
    const verified = await loadImage(encoded);
    if (verified.width !== width || verified.height !== height) {
        const error = new Error('Reader 图片规范化后无法精确重放尺寸');
        error.code = 'READER_IMAGE_PREFLIGHT_REJECTED';
        throw error;
    }
    const modelPayloadSha256 = crypto.createHash('sha256').update(encoded).digest('hex');
    return { ...image, base64: encoded.toString('base64'), mime: encodedMime, sha256: sourceSha256,
        sourceSha256, sourceBytes: source.length, sourceWidth, sourceHeight,
        modelPayloadSha256, modelPayloadBytes: encoded.length, modelPayloadWidth: width,
        modelPayloadHeight: height, modelPayloadTransform: API_READER_MODEL_IMAGE_TRANSFORM,
        modelPayloadNormalized: true };
}

async function normalizeModelImagePayload(image) {
    const prepared = await prepareApiReaderModelImagePayload(image);
    const { rawBytes, ...result } = prepared;
    return result;
}

function isDeterministicProviderImageError(error) {
    return /invalid upload request|image decode limit exceeded|invalid image data|multimodal data is corrupted|image.*(?:corrupt|cannot be processed|could not be decoded|decode.*limit)/i
        .test(String(error?.message || error || ''));
}

function isCorruptedMultimodalError(error) {
    return isDeterministicProviderImageError(error);
}

function modelImageEvidence(image, status = 'ready') {
    return { inputId: image.inputId, kind: image.kind, ordinal: image.ordinal,
        ...(image.url ? { url: image.url } : {}),
        ...(image.inlineSvgSourceSha256 ? { inlineSvgSourceSha256: image.inlineSvgSourceSha256,
            inlineSvgRenderContract: image.inlineSvgRenderContract, sourceLocationUrl: image.sourceLocationUrl } : {}),
        ...(image.pdfCropSourceSha256 ? { pdfCropSourceSha256: image.pdfCropSourceSha256,
            pdfCropContract: image.pdfCropContract, sourceLocationUrl: image.sourceLocationUrl } : {}),
        sha256: image.sourceSha256, sourceSha256: image.sourceSha256,
        sourceBytes: image.sourceBytes, sourceWidth: image.sourceWidth, sourceHeight: image.sourceHeight,
        modelPayloadSha256: image.modelPayloadSha256, modelPayloadBytes: image.modelPayloadBytes,
        modelPayloadWidth: image.modelPayloadWidth, modelPayloadHeight: image.modelPayloadHeight,
        modelPayloadTransform: image.modelPayloadTransform, status };
}

async function preflightReaderModelImages(images) {
    const ready = []; const rejected = [];
    for (const image of images) {
        try { ready.push(await prepareApiReaderModelImagePayload(image)); }
        catch (error) {
            if (error?.code !== 'READER_IMAGE_PREFLIGHT_REJECTED') throw error;
            console.log(`    [deep] ⚠️  Reader 图片预检排除 ${sanitizeLogField(image.inputId, 180)}: ${sanitizeLogField(error.message, 240)}`);
            rejected.push({ inputId: image.inputId, kind: image.kind, ordinal: image.ordinal,
                ...(image.url ? { url: image.url } : {}), sourceSha256: error.sourceSha256,
                sourceBytes: error.sourceBytes, ...(Number.isSafeInteger(error.sourceWidth)
                    ? { sourceWidth: error.sourceWidth, sourceHeight: error.sourceHeight } : {}),
                status: 'preflight-rejected', reason: 'decode-or-dimension-limit' });
        }
    }
    return { ready, rejected };
}

async function reencodeReaderModelImageForTargetBytes(image, targetBytes) {
    const source = modelImageSourceBytes(image);
    const decoded = await loadImage(source);
    let width = Math.max(1, Number(image?.modelPayloadWidth) || Number(decoded.width) || 1);
    let height = Math.max(1, Number(image?.modelPayloadHeight) || Number(decoded.height) || 1);
    const plans = [
        { scale: 1, quality: 82 },
        { scale: 1, quality: 74 },
        { scale: 0.85, quality: 78 },
        { scale: 0.85, quality: 70 },
        { scale: 0.72, quality: 72 },
        { scale: 0.72, quality: 62 },
        { scale: 0.58, quality: 65 },
        { scale: 0.46, quality: 58 },
        { scale: 0.36, quality: 52 }
    ];
    let best = null;
    for (const plan of plans) {
        const w = Math.max(1, Math.floor(width * plan.scale));
        const h = Math.max(1, Math.floor(height * plan.scale));
        const canvas = createCanvas(w, h);
        const context = canvas.getContext('2d');
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, w, h);
        context.drawImage(decoded, 0, 0, w, h);
        const encoded = canvas.toBuffer('image/jpeg', plan.quality);
        if (!best || encoded.length < best.buffer.length) {
            best = { buffer: encoded, width: w, height: h };
        }
        if (encoded.length <= targetBytes) break;
    }
    if (!best || best.buffer.length >= Number(image?.modelPayloadBytes || Infinity)) {
        return image;
    }
    const verified = await loadImage(best.buffer);
    if (verified.width !== best.width || verified.height !== best.height) {
        return image;
    }
    const modelPayloadSha256 = crypto.createHash('sha256').update(best.buffer).digest('hex');
    return {
        ...image,
        base64: best.buffer.toString('base64'),
        mime: 'image/jpeg',
        sha256: image.sourceSha256,
        sourceSha256: image.sourceSha256,
        modelPayloadSha256,
        modelPayloadBytes: best.buffer.length,
        modelPayloadWidth: best.width,
        modelPayloadHeight: best.height,
        modelPayloadTransform: image.modelPayloadTransform || API_READER_MODEL_IMAGE_TRANSFORM,
        modelPayloadNormalized: true
    };
}

async function compactReaderModelImagesForTotalBudget(images, options = {}) {
    const list = Array.isArray(images) ? images : [];
    const maxTotalBytes = Number.isInteger(options?.maxTotalBytes) && options.maxTotalBytes > 0
        ? options.maxTotalBytes
        : API_READER_MODEL_IMAGE_GATEWAY_TOTAL_BYTES;
    const sumBytes = items => items.reduce((acc, item) => acc + (Number(item?.modelPayloadBytes) || 0), 0);
    let totalBytes = sumBytes(list);
    if (list.length === 0 || totalBytes <= maxTotalBytes) {
        return list;
    }
    const result = [...list];
    const fairShareBytes = Math.max(48 * 1024, Math.floor(maxTotalBytes / result.length));
    const orderedIndexes = result
        .map((item, idx) => ({ idx, bytes: Number(item?.modelPayloadBytes) || 0 }))
        .sort((a, b) => b.bytes - a.bytes)
        .map(entry => entry.idx);

    for (const idx of orderedIndexes) {
        if (totalBytes <= maxTotalBytes) break;
        const current = result[idx];
        const currentBytes = Number(current?.modelPayloadBytes) || 0;
        if (currentBytes <= fairShareBytes) continue;
        const updated = await reencodeReaderModelImageForTargetBytes(current, fairShareBytes);
        result[idx] = updated;
        totalBytes = sumBytes(result);
    }

    if (totalBytes > maxTotalBytes) {
        const ratio = (maxTotalBytes / totalBytes) * 0.92;
        for (const idx of orderedIndexes) {
            if (totalBytes <= maxTotalBytes) break;
            const current = result[idx];
            const currentBytes = Number(current?.modelPayloadBytes) || 0;
            const target = Math.max(32 * 1024, Math.floor(currentBytes * ratio));
            if (currentBytes <= target) continue;
            const updated = await reencodeReaderModelImageForTargetBytes(current, target);
            result[idx] = updated;
            totalBytes = sumBytes(result);
        }
    }

    return result;
}

function selectReaderModelImagesWithinBudget(images) {
    const ready = []; const rejected = []; let totalBytes = 0; let totalPixels = 0;
    for (const image of images) {
        const pixels = image.modelPayloadWidth * image.modelPayloadHeight;
        if (totalBytes + image.modelPayloadBytes > API_READER_MODEL_IMAGE_TOTAL_BYTES
            || totalPixels + pixels > API_READER_MODEL_IMAGE_TOTAL_PIXELS) {
            rejected.push({ ...modelImageEvidence(image, 'preflight-rejected'), reason: 'total-payload-budget' });
            continue;
        }
        totalBytes += image.modelPayloadBytes; totalPixels += pixels; ready.push(image);
    }
    return { ready, rejected };
}

function providerImageExclusion(image) {
    return { contract: API_READER_PROVIDER_IMAGE_EXCLUSION_CONTRACT, inputId: image.inputId,
        sourceSha256: image.sourceSha256, modelPayloadSha256: image.modelPayloadSha256,
        reason: 'provider-deterministic-image-error' };
}

function normalizeProviderImageExclusions(value, available) {
    const entries = value === undefined ? [] : value;
    if (!Array.isArray(entries)) throw new Error('Reader provider 图片排除证据必须是数组');
    const byId = new Map(available.map(image => [image.inputId, image])); const seen = new Set();
    return entries.map(entry => {
        const image = byId.get(entry?.inputId);
        if (!image || seen.has(entry.inputId)
            || Object.keys(entry).sort().join('\0') !== ['contract', 'inputId', 'modelPayloadSha256', 'reason', 'sourceSha256'].sort().join('\0')
            || entry.contract !== API_READER_PROVIDER_IMAGE_EXCLUSION_CONTRACT
            || entry.sourceSha256 !== image.sourceSha256 || entry.modelPayloadSha256 !== image.modelPayloadSha256
            || entry.reason !== 'provider-deterministic-image-error') {
            throw new Error('Reader provider 图片排除证据无法与当前像素载荷重放');
        }
        seen.add(entry.inputId); return structuredClone(entry);
    }).sort((left, right) => left.inputId.localeCompare(right.inputId));
}

async function requestReaderModelWithImageIsolation({ requestModel, buildMessages, imageInputs, maxTokens,
    requestOptions, existingExclusions = [] } = {}) {
    if (typeof requestModel !== 'function' || typeof buildMessages !== 'function' || !Array.isArray(imageInputs)) {
        throw new Error('Reader 图片隔离请求参数不完整');
    }
    let exclusions = normalizeProviderImageExclusions(existingExclusions, imageInputs);
    const excludedIds = () => new Set(exclusions.map(item => item.inputId));
    const failWithExclusions = error => {
        const failure = error instanceof Error ? error : new Error(String(error));
        failure.providerImageExclusions = structuredClone(exclusions);
        throw failure;
    };
    for (let round = 0; round <= imageInputs.length; round += 1) {
        const active = imageInputs.filter(image => !excludedIds().has(image.inputId));
        try {
            const raw = await requestModel(buildMessages(active), maxTokens, requestOptions);
            return { raw, activeInputs: active, exclusions };
        } catch (error) {
            if (!isDeterministicProviderImageError(error) || active.length === 0) failWithExclusions(error);
            const rejected = [];
            if (active.length === 1) rejected.push(active[0]);
            else {
                for (const image of active) {
                    try {
                        await requestModel([{ role: 'user', content: [
                            { type: 'text', text: '仅验证附件图像是否可被当前模型端点解码；不需要分析内容。' },
                            buildImageContent(image.label, image.base64, image.mime)
                        ] }], 32, { ...requestOptions, maxRetries: 1,
                            reasoningStage: 'apiReaderImageProbe',
                            usageContext: { ...(requestOptions?.usageContext || {}), stage: 'apiReaderImageProbe',
                                imageInputId: image.inputId } });
                    } catch (probeError) {
                        if (isDeterministicProviderImageError(probeError)) rejected.push(image);
                        else if (!['MODEL_OUTPUT_TRUNCATED', 'MODEL_OUTPUT_INCOMPLETE'].includes(probeError?.code)) {
                            failWithExclusions(probeError);
                        }
                    }
                }
            }
            if (rejected.length === 0) failWithExclusions(error);
            console.log(`    [deep] ⚠️  Reader provider 拒绝图片，隔离后重试: ${rejected.map(
                image => sanitizeLogField(image.inputId, 120)).join(', ')}`);
            exclusions = normalizeProviderImageExclusions([...exclusions, ...rejected.map(providerImageExclusion)], imageInputs);
        }
    }
    throw new Error('Reader provider 图片隔离超出有界尝试');
}

function removeUnapprovedMarkdownImages(text, allowedUrls) {
    if (!text) return text;
    const allowed = new Set(allowedUrls || []);
    return text.replace(/!\[(?:\\.|[^\]\\])*\]\(([^)]+)\)/g, (match, url) => {
        return allowed.has(url) ? match : '';
    });
}

function sanitizeMarkdownImageAlt(caption, fallback) {
    const singleLine = String(caption || fallback || '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return singleLine
        .replace(/\\/g, '\\\\')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]');
}

function sanitizeLogField(value, maxChars = 180) {
    const clean = String(value || '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return clean.length > maxChars ? `${clean.slice(0, maxChars - 3)}...` : clean;
}

const ALLOWED_IMAGE_INSERTION_SECTIONS = new Set([
    '核心摘要',
    '方法概述和架构',
    '核心创新点',
    '实验结果',
    '细节详述'
]);

function isAllowedImageInsertionSection(section) {
    return ALLOWED_IMAGE_INSERTION_SECTIONS.has(section);
}

const GENERIC_IMAGE_NARRATIVE_PATTERNS = Object.freeze([
    /论文的关键实验比较.*读图时需同时保留正文列出的数据集、指标方向和实验条件/,
    /这项视觉证据只支持图注与正文对应设置下的比较，不能外推为未测试条件中的统一结论/,
    /论文的系统结构或处理流程.*组件职责和数据流逐项对照/,
    /图中的箭头和分支用于说明已披露的组件关系，不代表正文未声明的额外训练阶段/,
    /论文的实现细节或数据示例.*核对实现条件与适用边界/,
    /图示用于补足实现语境，不替代论文未报告的配置、消融或部署测量/
]);

const IMAGE_NARRATIVE_STOP_TERMS = new Set([
    '下图', '图中', '论文', '方法', '结果', '实验', '模型', '系统', '数据', '说明', '展示',
    '比较', '核对', '边界', '条件', '结论', '结构', '流程', '可见', '支持', '不能'
]);

function imageNarrativeTerms(text) {
    const value = String(text || '').normalize('NFKC').toLowerCase();
    const terms = new Set();
    for (const match of value.matchAll(/[a-z][a-z0-9_.+-]{2,}|\d+(?:\.\d+)?%?/g)) {
        if (!IMAGE_NARRATIVE_STOP_TERMS.has(match[0])) terms.add(match[0]);
    }
    for (const match of value.matchAll(/[\u4e00-\u9fff]{4,}/g)) {
        const run = match[0];
        for (let index = 0; index <= run.length - 4; index++) {
            const term = run.slice(index, index + 4);
            if (!IMAGE_NARRATIVE_STOP_TERMS.has(term)) terms.add(term);
        }
    }
    return terms;
}

function imageNarrativeHasOverlap(source, narrative) {
    const sourceTerms = imageNarrativeTerms(source);
    const narrativeTerms = imageNarrativeTerms(narrative);
    return [...sourceTerms].some(term => narrativeTerms.has(term));
}

function validateImageNarrativeContext(lead, explanation, context = {}) {
    const normalizedLead = sanitizeImagePlanText(lead, 220);
    const normalizedExplanation = sanitizeImagePlanText(explanation, 320);
    if (!normalizedLead) return 'missing_lead';
    if (!normalizedExplanation) return 'missing_explanation';
    if (!/[\u4e00-\u9fff]/.test(normalizedLead)
        || !/[\u4e00-\u9fff]/.test(normalizedExplanation)) return 'non_chinese_context';
    if (normalizedLead.length < 18 || normalizedExplanation.length < 30) return 'context_too_short';
    if (!/(?:下图|如下图)/.test(normalizedLead)
        || !/(?:核对|观察|比较|追踪|辨认|判断|查看|阅读重点|验证)/.test(normalizedLead)) {
        return 'lead_missing_reading_task';
    }
    if (GENERIC_IMAGE_NARRATIVE_PATTERNS.some(pattern => (
        pattern.test(normalizedLead) || pattern.test(normalizedExplanation)
    ))) return 'generic_boilerplate';
    if (!/(?:图中|曲线|热图|色块|箭头|分支|波形|语谱图|频谱|样例|柱状|散点|轨迹|矩阵|流程)/.test(normalizedExplanation)) {
        return 'explanation_missing_visible_evidence';
    }
    if (!/(?:仅|只|不能|不等于|不直接|未|边界|条件|范围|限于|仍需)/.test(normalizedExplanation)) {
        return 'explanation_missing_conclusion_boundary';
    }
    if (context.anchorText && !imageNarrativeHasOverlap(context.anchorText, normalizedLead)) {
        return 'lead_not_bound_to_anchor';
    }
    if (context.conclusionText
        && !imageNarrativeHasOverlap(context.conclusionText, normalizedExplanation)) {
        return 'explanation_not_bound_to_conclusion';
    }
    return null;
}

function sanitizeImagePlanText(text, maxChars = 260) {
    return String(text || '')
        .replace(/!\[(?:\\.|[^\]\\])*\]\([^)]+\)/g, '')
        .replace(/<img\b[^>]*>/gi, '')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxChars)
        .trim();
}

function buildImageAnchorCatalog(analysis) {
    const entries = [];
    [...ALLOWED_IMAGE_INSERTION_SECTIONS].forEach((section, sectionIndex) => {
        const bounds = findSectionBounds(analysis, section);
        if (!bounds) return;
        const sectionText = analysis.slice(bounds.contentStart, bounds.end);
        const paragraphs = sectionText.split(/\n\s*\n/).map(text => text.trim()).filter(text =>
            text && !/^!\[/.test(text) && !/^#{1,6}\s/.test(text)
        );
        paragraphs.forEach((text, paragraphIndex) => entries.push({
            id: `s${sectionIndex + 1}p${paragraphIndex + 1}`,
            section,
            text,
            preview: sanitizeImagePlanText(text, 160)
        }));
    });
    return entries;
}

function formatImageAnchorCatalog(analysis) {
    const entries = buildImageAnchorCatalog(analysis);
    if (entries.length === 0) return '无可用段落定位点';
    return entries.map(entry => `${entry.id} | ${entry.section} | ${entry.preview}`).join('\n');
}

function buildImageInsertionBlock(plan, imageInfo) {
    const parts = [];
    if (plan.lead) parts.push(plan.lead);
    const alt = sanitizeMarkdownImageAlt(
        imageInfo.displayCaption || imageInfo.caption,
        `图${plan.imageNumber}`
    );
    parts.push(`![${alt}](${imageInfo.url})`);
    if (plan.explanation) parts.push(plan.explanation);
    return parts.join('\n\n');
}

function paragraphEndAfter(text, offset) {
    const paragraphEnd = text.indexOf('\n\n', offset);
    return paragraphEnd >= 0 ? paragraphEnd : text.length;
}

function insertImageBlockIntoSection(analysis, plan, imageInfo) {
    const bounds = findSectionBounds(analysis, plan.section);
    const diagnostics = {
        imageNumber: plan.imageNumber,
        section: plan.section,
        paragraphId: plan.paragraphId || '',
        anchorProvided: Boolean(plan.anchor),
        anchorMatched: false,
        fallbackToSectionEnd: false,
        inserted: false
    };
    if (!bounds) return { analysis, inserted: false, diagnostics: { ...diagnostics, rejectionReason: 'section_not_found' } };

    const block = buildImageInsertionBlock(plan, imageInfo);
    let sectionText = analysis.slice(bounds.contentStart, bounds.end);
    if (!plan.anchor) {
        return { analysis, inserted: false, diagnostics: { ...diagnostics, rejectionReason: 'anchor_required' } };
    }
    const anchorIndex = sectionText.indexOf(plan.anchor);
    if (anchorIndex < 0) {
        return { analysis, inserted: false, diagnostics: { ...diagnostics, rejectionReason: 'anchor_not_found' } };
    }
    diagnostics.anchorMatched = true;
    const insertOffset = paragraphEndAfter(sectionText, anchorIndex + plan.anchor.length);

    const beforeSection = analysis.slice(0, bounds.contentStart);
    const afterSection = analysis.slice(bounds.end);
    const beforeInsert = sectionText.slice(0, insertOffset).replace(/\s+$/, '');
    const afterInsert = sectionText.slice(insertOffset).replace(/^\s+/, '\n\n');

    return {
        analysis: `${beforeSection}${beforeInsert}\n\n${block}\n\n${afterInsert}${afterSection}`.replace(/\n{4,}/g, '\n\n\n'),
        inserted: true,
        diagnostics: { ...diagnostics, inserted: true }
    };
}

function normalizeGenericImageOrder(analysis, selectedImageUrls) {
    let updated = analysis;
    let genericAltIndex = 0;
    updated = updated.replace(/!\[图\d+\]\(([^)]+)\)/g, (match, url) => {
        if (!selectedImageUrls.includes(url)) return match;
        genericAltIndex++;
        return `![图${genericAltIndex}](${url})`;
    });

    const selectedSet = new Set(selectedImageUrls);
    const orderedSelectedImageUrls = [];
    for (const match of updated.matchAll(/!\[(?:\\.|[^\]\\])*\]\(([^)]+)\)/g)) {
        const url = match[1];
        if (selectedSet.has(url) && !orderedSelectedImageUrls.includes(url)) {
            orderedSelectedImageUrls.push(url);
        }
    }
    return { analysis: updated, selectedImageUrls: orderedSelectedImageUrls };
}

function applyImageInsertionPlan(analysis, plans, imageInfos, maxInsertions = IMAGE_INSERTION_MAX) {
    let updated = analysis;
    const anchorEntries = buildImageAnchorCatalog(analysis);
    const anchorCatalog = new Map(anchorEntries.map((entry, index) => [entry.id, { ...entry, order: index }]));
    const resolvedPlans = plans.map(plan => {
        if (!plan.paragraphId) return plan;
        const entry = anchorCatalog.get(plan.paragraphId);
        if (!entry || entry.section !== plan.section) {
            return { ...plan, anchorResolutionError: 'paragraph_id_not_found' };
        }
        if (plan.legacyNarrative === true) {
            return { ...plan, anchor: entry.text };
        }
        if (!plan.conclusionParagraphId) {
            return { ...plan, anchorResolutionError: 'conclusion_paragraph_id_required' };
        }
        const conclusionEntry = anchorCatalog.get(plan.conclusionParagraphId);
        if (!conclusionEntry || conclusionEntry.section !== plan.section
            || conclusionEntry.order < entry.order) {
            return { ...plan, anchorResolutionError: 'conclusion_paragraph_id_not_found' };
        }
        const narrativeIssue = validateImageNarrativeContext(plan.lead, plan.explanation, {
            anchorText: entry.text,
            conclusionText: conclusionEntry.text
        });
        if (narrativeIssue) return { ...plan, anchorResolutionError: narrativeIssue };
        return {
            ...plan,
            anchor: entry.text,
            conclusion: conclusionEntry.text
        };
    });
    const selectedImageUrls = [];
    const insertionDiagnostics = [];
    for (const plan of resolvedPlans) {
        if (selectedImageUrls.length >= maxInsertions) {
            insertionDiagnostics.push({
                imageNumber: plan.imageNumber,
                section: plan.section,
                paragraphId: plan.paragraphId || '',
                anchorProvided: Boolean(plan.anchor),
                anchorMatched: false,
                fallbackToSectionEnd: false,
                inserted: false,
                rejectionReason: 'insertion_limit'
            });
            continue;
        }
        const imageInfo = imageInfos[plan.imageNumber - 1];
        if (!imageInfo) {
            insertionDiagnostics.push({
                imageNumber: plan.imageNumber,
                section: plan.section,
                paragraphId: plan.paragraphId || '',
                anchorProvided: Boolean(plan.anchor),
                anchorMatched: false,
                fallbackToSectionEnd: false,
                inserted: false,
                rejectionReason: 'image_not_found'
            });
            continue;
        }
        if (plan.anchorResolutionError) {
            insertionDiagnostics.push({
                imageNumber: plan.imageNumber,
                section: plan.section,
                paragraphId: plan.paragraphId || '',
                anchorProvided: false,
                anchorMatched: false,
                fallbackToSectionEnd: false,
                inserted: false,
                rejectionReason: plan.anchorResolutionError
            });
            continue;
        }
        const result = insertImageBlockIntoSection(updated, plan, imageInfo);
        insertionDiagnostics.push(result.diagnostics);
        if (!result.inserted) continue;
        updated = result.analysis;
        selectedImageUrls.push(imageInfo.url);
    }

    updated = removeUnapprovedMarkdownImages(updated, selectedImageUrls);
    return { ...normalizeGenericImageOrder(updated, selectedImageUrls), insertionDiagnostics };
}

module.exports = {
    IMAGE_INSERTION_MAX,
    isAllowedImageInsertionSection,
    validateImageNarrativeContext,
    sanitizeImagePlanText,
    buildImageAnchorCatalog,
    formatImageAnchorCatalog,
    buildImageInsertionBlock,
    normalizeGenericImageOrder,
    applyImageInsertionPlan,
    API_READER_FIGURE_MAX_BYTES,
    API_READER_MODEL_IMAGE_MAX_DIMENSION,
    API_READER_MODEL_IMAGE_MAX_PIXELS,
    API_READER_MODEL_IMAGE_SOURCE_MAX_PIXELS,
    API_READER_MODEL_IMAGE_MAX_BYTES,
    API_READER_MODEL_IMAGE_TOTAL_BYTES,
    API_READER_MODEL_IMAGE_GATEWAY_TOTAL_BYTES,
    API_READER_MODEL_IMAGE_TOTAL_PIXELS,
    API_READER_MODEL_IMAGE_TRANSFORM,
    ALLOWED_API_READER_MODEL_IMAGE_TRANSFORMS,
    API_READER_PROVIDER_IMAGE_EXCLUSION_CONTRACT,
    READER_SAVED_REQUEST_INPUT_PROOF,
    sanitizeTrustedArxivSvg,
    prepareTrustedArxivFigureBuffer,
    isPermanentApiReaderFigureFailure,
    materializeApiReaderFigures,
    fitApiReaderFigureDimensions,
    fetchArxivFigureBytesUncached,
    imageCachePaths,
    readCachedImage,
    writeCachedImage,
    downloadImageBase64Uncached,
    downloadImageBase64Detailed,
    downloadImageBase64,
    downloadImagesSerial,
    scoreImageCandidate,
    selectImageCandidates,
    normalizeImageInfos,
    sanitizeImageManifestRecords,
    sanitizeSelectedImageUrls,
    sanitizeImageManifestHttpsOnly,
    sanitizeImageManifestInPlace,
    sanitizePaperImageRecovery,
    imageUrlBasename,
    mergeImageInfoMetadata,
    buildImageContent,
    modelImageSourceBytes,
    prepareApiReaderModelImagePayload,
    normalizeModelImagePayload,
    isDeterministicProviderImageError,
    isCorruptedMultimodalError,
    modelImageEvidence,
    preflightReaderModelImages,
    compactReaderModelImagesForTotalBudget,
    selectReaderModelImagesWithinBudget,
    providerImageExclusion,
    normalizeProviderImageExclusions,
    requestReaderModelWithImageIsolation,
    removeUnapprovedMarkdownImages,
    sanitizeMarkdownImageAlt,
    sanitizeLogField
};
