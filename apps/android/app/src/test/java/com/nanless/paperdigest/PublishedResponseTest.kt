package com.nanless.paperdigest

import com.nanless.paperdigest.data.*
import com.nanless.paperdigest.ui.UiState
import kotlinx.coroutines.runBlocking
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import okio.Buffer
import okio.ForwardingSource
import okio.buffer
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

class PublishedResponseTest {
    private val http = SafeHttp.publishedSite()
    private fun read(code: Int, broken: Boolean, onRead: () -> Unit = {}): ByteArray {
        val stream = object : ForwardingSource(Buffer().writeUtf8("body")) {
            override fun read(sink: Buffer, byteCount: Long): Long {
                onRead()
                val n = super.read(sink, byteCount)
                if (broken && n < 0) throw IOException("interrupted")
                return n
            }
        }.buffer()
        val body = object : ResponseBody() {
            override fun source() = stream
            override fun contentType() = null
            override fun contentLength() = if (broken) 8L else 4L
        }
        val response = Response.Builder().request(Request.Builder().url(CatalogRepository.SITE).build())
            .protocol(Protocol.HTTP_1_1).message("fixture").code(code).body(body).build()
        return http.readResponse(response, 32) { true }.requirePublishedBytes()
    }

    @Test fun interruptedErrorBodyCannotChangeWithdrawalIntoTransportFallback() {
        val stale = Article("p", "old", "old", "https://example.org", "https://example.org",
            "a".repeat(64), "2026-12-01", isStale = true)
        val preview = UiState(selectedPaperId = "p", article = stale, readingMaterialID = "A")
        for (code in listOf(404,410,401,403)) for (broken in listOf(false,true)) {
            var reads = 0
            val error = runCatching { read(code, broken) { reads++ } }.exceptionOrNull() as PublishedHttpStatus
            assertEquals(code, error.status)
            assertEquals(0, reads)
            assertFalse(mayShowPreviousArticle(error, false))
            assertNull(preview.afterArticleFailure("p", true, error).article)
        }
        assertEquals("body", read(200, false).decodeToString())
        assertTrue(runCatching { read(200, true) }.isFailure)
        assertTrue(mayShowPreviousArticle(java.net.SocketTimeoutException(), false))
    }

    @Test fun legacyIndexProbeOnlyFollowsMissingManifestStatuses() = runBlocking {
        for (code in listOf(404,410,401,403)) {
            val urls = mutableListOf<String>()
            val result = runCatching {
                CatalogRepository.catalogIndexEntry { url ->
                    urls += url
                    read(if (urls.size == 1) code else 200, urls.size == 1)
                }
            }
            if (code == 404 || code == 410) {
                assertEquals(CatalogRepository.SITE + "index.json", result.getOrThrow().first)
                assertEquals(2, urls.size)
            } else {
                assertEquals(code, (result.exceptionOrNull() as PublishedHttpStatus).status)
                assertEquals(1, urls.size)
            }
        }
    }
}
