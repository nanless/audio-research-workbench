'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const utils = require('../scripts/utils.js');
const deepAnalyzer = require('../scripts/deep-analyzer.js');

// 回归：deepseek-v4.1-flash 下 primaryAnalysis/apiReaderArticle 以 max 运行，
// SSE 在 300s 网关上限处中断后，重试必须按模型合法档位逐级降档并最终成功，
// 不能仍以 max 反复重撞上限（Reader 仅 2 次传输尝试会因此直接失败）。
test('deepseek max stages downgrade to legal efforts on STREAM_300S_CUTOFF and succeed', async () => {
    const prevEffort = process.env.PD_OPENAI_RESPONSES_REASONING_EFFORT;
    const prevTiered = process.env.PD_TIERED_REASONING_EFFORT;
    const prevStream = process.env.PD_OPENAI_RESPONSES_STREAM;
    const attemptsByStage = { primaryAnalysis: 0, apiReaderArticle: 0 };
    const seenEffortsByStage = { primaryAnalysis: [], apiReaderArticle: [] };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const parsed = JSON.parse(raw);
            const stage = parsed.prompt_cache_key?.includes(':reader:') ? 'apiReaderArticle' : 'primaryAnalysis';
            seenEffortsByStage[stage].push(parsed.reasoning?.effort || null);
            attemptsByStage[stage] += 1;
            const cutoffsBeforeSuccess = stage === 'primaryAnalysis' ? 2 : 1;
            if (attemptsByStage[stage] <= cutoffsBeforeSuccess) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
                res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"r1","status":"in_progress"}}\n\n');
                setTimeout(() => { res.socket?.destroy(); }, 60);
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            const completed = {
                type: 'response.completed',
                response: {
                    id: 'r2',
                    status: 'completed',
                    output_text: `ok:${stage}:${parsed.reasoning?.effort}`,
                    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
                }
            };
            res.write(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`);
            res.end();
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
        process.env.PD_OPENAI_RESPONSES_REASONING_EFFORT = 'max';
        process.env.PD_TIERED_REASONING_EFFORT = '1';
        process.env.PD_OPENAI_RESPONSES_STREAM = '1';
        for (const [stage, maxRetries] of [['primaryAnalysis', 3], ['apiReaderArticle', 2]]) {
            const response = await deepAnalyzer.callModelWithConfig(
                [{ role: 'user', content: `test ${stage}` }],
                8192,
                maxRetries,
                {
                    model: 'deepseek-v4.1-flash',
                    endpoint: `http://127.0.0.1:${port}/v1/responses`,
                    key: 'sk-test-local-dummy-key',
                    reasoningStage: stage,
                    usageContext: { paperId: '2611.30001', stage },
                    sleepFn: async () => {},
                    requestFn: (apiUrl, _endpoint, _model, bodyObj, headers, opts) => utils.requestJson(
                        apiUrl,
                        bodyObj,
                        headers,
                        { ...opts, stream300sCutoffThresholdMs: 35 }
                    )
                }
            );
            assert.equal(response, `ok:${stage}:${stage === 'primaryAnalysis' ? 'low' : 'high'}`);
        }
        assert.deepEqual(seenEffortsByStage.primaryAnalysis, ['max', 'high', 'low']);
        assert.deepEqual(seenEffortsByStage.apiReaderArticle, ['max', 'high']);
    } finally {
        if (prevEffort === undefined) delete process.env.PD_OPENAI_RESPONSES_REASONING_EFFORT;
        else process.env.PD_OPENAI_RESPONSES_REASONING_EFFORT = prevEffort;
        if (prevTiered === undefined) delete process.env.PD_TIERED_REASONING_EFFORT;
        else process.env.PD_TIERED_REASONING_EFFORT = prevTiered;
        if (prevStream === undefined) delete process.env.PD_OPENAI_RESPONSES_STREAM;
        else process.env.PD_OPENAI_RESPONSES_STREAM = prevStream;
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
    }
});
