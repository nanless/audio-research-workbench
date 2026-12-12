package com.nanless.paperdigest

import com.nanless.paperdigest.data.*
import com.nanless.paperdigest.ui.UiState
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files
import java.time.Instant

class CatalogProbeTransitionTest {
    @Test fun offlineDuringManifestFailureStopsBeforeFallback() = runBlocking {
        val root = Files.createTempDirectory("probe-offline").toRealPath().toFile()
        try {
            val personal = PersonalStore(root)
            val requests = mutableListOf<String>()
            val repository = CatalogRepository(null, personal) { url, _ ->
                requests += url
                personal.updateSettings(JSONObject().put("offlineMode", true))
                throw PublishedHttpStatus(404)
            }
            assertTrue(runCatching { repository.hasPublishedCatalogUpdate() }.exceptionOrNull() is CatalogProbeOffline)
            assertEquals(1, requests.size)
        } finally { root.deleteRecursively() }
    }

    @Test fun onlySuccessfulChecksAdvanceTimeAndConnectivityDoesNotBypassCooldown() = runBlocking {
        val initial = Instant.parse("2026-12-01T00:00:00Z")
        var elapsed = 0L
        var offline = false
        var snapshot = "a"
        var probes = 0
        var syncs = 0
        var checks = 0
        var action: () -> Boolean = { false }
        val port = object : CatalogMaintenancePort {
            override fun summary() = JSONObject().put("snapshotID", snapshot).put("paperCount", 1)
                .put("syncedAt", initial.toString())
            override suspend fun hasPublishedCatalogUpdate(): Boolean { probes++; return action() }
            override suspend fun sync(onProgress: (Int,Int,String) -> Unit): JSONObject {
                syncs++
                snapshot = "b"
                return summary()
            }
            override fun aggregateStamp() = AggregateCatalogStamp("a".repeat(64), "epoch")
            override suspend fun aggregateCatalog(): PublishedAggregateCatalog? = null
            override suspend fun preloadAggregateDocument(id: String, expected: AggregateCatalogStamp,
                withCommitLock: suspend (() -> Unit) -> Unit) = Unit
            override fun papers() = emptyList<Paper>()
            override suspend fun preloadArticle(paper: Paper) = Unit
        }
        val owner = Any()
        val lock = Mutex()
        val coordinator = CatalogMaintenanceCoordinator(
            installBackground = false, foregroundOwners = mutableSetOf(owner), scope = { this },
            maintenance = { lock }, settings = { JSONObject().put("offlineMode", offline).put("syncHours",12) },
            library = port, hasActiveTasks = { false }, hasSelectedAggregate = { false }, readingGeneration = { 0L },
            pauseAggregatePreviews = {}, resumeAggregatePreviews = {}, enterAggregateBrowser = {},
            leaveAggregateBrowser = {}, retireAggregateBrowser = {}, executeAggregateBrowser = { _,_,_,_ -> JSONObject() },
            runTask = { _, body -> body() }, onCatalogCheckedAt = { checks++ }, onNotice = {}, onRefresh = {},
            updatePeriodicSchedule = {}, elapsedRealtimeMillis = { elapsed },
            currentTimeMillis = { initial.toEpochMilli() + elapsed }, nowIso = { initial.plusMillis(elapsed).toString() }
        )
        suspend fun probe() = coordinator.catalogOutcome(initialDelayMillis = 1)
        coordinator.readingViewVisible(owner, true)
        assertEquals(CatalogOutcome.YIELDED, probe())
        coordinator.readingViewVisible(owner, false)
        offline = true
        assertEquals(CatalogOutcome.NOT_DUE, probe())
        assertEquals(0, probes)
        offline = false
        action = { offline = true; false }
        assertEquals(CatalogOutcome.NOT_DUE, probe())
        assertEquals(0, checks)
        offline = false
        action = { false }
        assertEquals(CatalogOutcome.CHECKED, probe())
        elapsed = 59_999L
        assertEquals(CatalogOutcome.NOT_DUE, probe())
        assertEquals(2, probes)
        elapsed++
        action = { throw java.net.SocketTimeoutException() }
        assertEquals(CatalogOutcome.TRANSIENT, probe())
        coordinator.onValidatedNetworkAvailable()
        elapsed += 299_999L
        assertEquals(CatalogOutcome.NOT_DUE, probe())
        assertEquals(3, probes)
        assertEquals(1, checks)
        elapsed++
        action = { true }
        assertEquals(CatalogOutcome.UPDATED, probe())
        assertEquals(2, checks)
        elapsed = 12 * 3_600_000L
        assertEquals(CatalogOutcome.CHECKED, coordinator.catalogOutcome())
        assertEquals(3, checks)
        assertEquals(2, syncs)
    }

    @Test fun catalogFailureDoesNotExposeOldBodyOrInvalidateVerifiedSupplement() {
        val article = Article("p", "正文", "正文", "https://example.org", "https://example.org",
            "a".repeat(64), "2026-11-01")
        val current = UiState(selectedPaperId = "p", article = article, readingMaterialID = "token")
        val invalid = IllegalArgumentException("SHA")
        assertSame(article, current.afterArticleFailure("p", true, invalid).article)
        assertNull(current.afterArticleFailure("p", true, invalid, checkingCatalog = true).article)
        val timedOut = current.afterArticleFailure("p", true, java.net.SocketTimeoutException(), checkingCatalog = true)
        assertTrue(timedOut.article!!.isStale)
        assertSame(timedOut, timedOut.afterArticleFailure("another", true, invalid))
        assertFalse(mayShowPreviousArticle(java.io.IOException("storage"), false))
        assertFalse(mayShowPreviousArticle(AppFailure("integrity", "TLS"), false))
    }
}
