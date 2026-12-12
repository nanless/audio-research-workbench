package com.nanless.paperdigest

import com.nanless.paperdigest.data.*
import com.nanless.paperdigest.ui.UiState
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files
import java.time.Instant

class CatalogProbeTransitionTest {
    @Test fun onlyThePreloadRequestDeadlineIsRecoverable() = kotlinx.coroutines.test.runTest {
        val requestFailure = runCatching {
            fetchPreloadBytes { kotlinx.coroutines.awaitCancellation() }
        }.exceptionOrNull()
        assertTrue(requestFailure is java.io.IOException)
        assertArrayEquals(byteArrayOf(1), fetchPreloadBytes { byteArrayOf(1) })
        val parentFailure = runCatching {
            kotlinx.coroutines.withTimeout(100L) {
                fetchPreloadBytes { kotlinx.coroutines.awaitCancellation() }
            }
        }.exceptionOrNull()
        assertTrue(parentFailure is kotlinx.coroutines.TimeoutCancellationException)
    }

    @Test fun preloadRetriesIncompleteChecksAndFailedFetchesUntilBatchCompletes() = runBlocking {
        val lock = Mutex()
        val stamp = AggregateCatalogStamp("a".repeat(64), "epoch")
        val phases = mutableListOf<String>()
        var attempts = 0
        val port = object : CatalogMaintenancePort {
            override fun summary() = JSONObject()
            override suspend fun hasPublishedCatalogUpdate() = false
            override suspend fun sync(onProgress: (Int, Int, String) -> Unit) = error("unexpected sync")
            override fun aggregateStamp() = stamp
            override suspend fun prepareAggregatePreload(expected: AggregateCatalogStamp): AggregatePreloadBatch {
                assertEquals(stamp, expected)
                assertTrue(lock.isLocked)
                val attempt = ++attempts
                val request = PendingAggregatePreload { withCommitLock ->
                    assertFalse(lock.isLocked)
                    phases += "fetch $attempt"
                    if (attempt == 2) throw java.io.IOException("temporary failure")
                    withCommitLock {
                        assertTrue(lock.isLocked)
                        phases += "commit $attempt"
                    }
                }
                return AggregatePreloadBatch(listOf(request), allCachesChecked = attempt != 1)
            }
            override fun papers() = emptyList<Paper>()
            override suspend fun preloadArticle(paper: Paper) = Unit
        }
        val coordinator = CatalogMaintenanceCoordinator(
            installBackground = false, foregroundOwners = mutableSetOf(), scope = { this },
            maintenance = { lock }, settings = { JSONObject() }, library = port,
            hasActiveTasks = { false }, hasSelectedAggregate = { false }, readingGeneration = { 0L },
            pauseAggregatePreviews = {}, resumeAggregatePreviews = {}, enterAggregateBrowser = {},
            leaveAggregateBrowser = {}, retireAggregateBrowser = {}, executeAggregateBrowser = { _, _, _, _ -> JSONObject() },
            runTask = { _, gate, body -> gate(); body() }, onCatalogCheckedAt = {}, onNotice = {}, onRefresh = {},
            updatePeriodicSchedule = {},
        )
        repeat(4) {
            coordinator.schedulePublishedPreload()
            coordinator.publishedPreload.get()?.join()
        }
        assertEquals(3, attempts)
        assertEquals(listOf("fetch 1", "commit 1", "fetch 2", "fetch 3", "commit 3"), phases)
    }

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
        var failSync = false
        var checks = 0
        var action: () -> Boolean = { false }
        val port = object : CatalogMaintenancePort {
            override fun summary() = JSONObject().put("snapshotID", snapshot).put("paperCount", 1)
                .put("syncedAt", initial.toString())
            override suspend fun hasPublishedCatalogUpdate(): Boolean { probes++; return action() }
            override suspend fun sync(onProgress: (Int,Int,String) -> Unit): JSONObject {
                syncs++
                if (failSync) throw java.net.SocketTimeoutException()
                snapshot = "b"
                return summary()
            }
            override fun aggregateStamp() = AggregateCatalogStamp("a".repeat(64), "epoch")
            override suspend fun prepareAggregatePreload(expected: AggregateCatalogStamp): AggregatePreloadBatch? = null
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
            runTask = { _, gate, body -> gate(); body() }, onCatalogCheckedAt = { checks++ }, onNotice = {}, onRefresh = {},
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
        assertEquals(CatalogOutcome.COOLING_DOWN, probe())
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

        failSync = true
        assertEquals(CatalogOutcome.TRANSIENT, coordinator.catalogWorkerOutcome())
        elapsed += 30_000L
        var waited = false
        val recovered = coordinator.catalogWorkerOutcome { remaining ->
            waited = true
            assertEquals(270_000L, remaining)
            elapsed += remaining - 1
            assertEquals(CatalogOutcome.COOLING_DOWN, coordinator.catalogOutcome())
            assertEquals(3, syncs)
            assertEquals(3, checks)
            failSync = false
            elapsed++
        }
        assertTrue(waited)
        assertEquals(CatalogOutcome.CHECKED, recovered)
        assertEquals(4, syncs)
        assertEquals(4, checks)
        assertEquals(CatalogWorkAction.SUCCESS, catalogWorkAction(recovered, 1))

        failSync = true
        assertEquals(CatalogOutcome.TRANSIENT, coordinator.catalogWorkerOutcome())
        val skipped = coordinator.catalogWorkerOutcome { offline = true }
        assertEquals(CatalogOutcome.NOT_DUE, skipped)
        assertEquals(5, syncs)
        assertEquals(4, checks)
    }

    @Test fun workerDoesNotFinishEarlyOrRetryPermanentErrors() {
        for (outcome in listOf(CatalogOutcome.TRANSIENT, CatalogOutcome.COOLING_DOWN)) {
            assertEquals(CatalogWorkAction.RETRY, catalogWorkAction(outcome, 0))
            assertEquals(CatalogWorkAction.RETRY, catalogWorkAction(outcome, 1))
            assertEquals(CatalogWorkAction.FAILURE, catalogWorkAction(outcome, 2))
        }
        assertEquals(CatalogWorkAction.FAILURE, catalogWorkAction(CatalogOutcome.FAILED, 0))
        assertEquals(CatalogWorkAction.SUCCESS, catalogWorkAction(CatalogOutcome.NOT_DUE, 0))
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

class ManualCatalogEpochTest {
    @Test fun oldCommandsCannotRegisterOrPublishInReplacementWorkspace() = runBlocking {
        val root = Files.createTempDirectory("catalog-epoch").toRealPath().toFile()
        try {
            val dispatch = WorkspaceDispatch(root)
            val lock = Mutex()
            val jobs = mutableListOf<String>()
            val requests = mutableListOf<String>()
            val checked = mutableListOf<String>()
            val port = object : CatalogMaintenancePort {
                override fun summary() = JSONObject()
                override suspend fun hasPublishedCatalogUpdate() = false
                override suspend fun sync(onProgress: (Int,Int,String) -> Unit): JSONObject {
                    requests += dispatch.epoch
                    return summary()
                }
                override fun aggregateStamp() = AggregateCatalogStamp("a".repeat(64), "epoch")
                override suspend fun prepareAggregatePreload(expected: AggregateCatalogStamp): AggregatePreloadBatch? = null
                override fun papers() = emptyList<Paper>()
                override suspend fun preloadArticle(paper: Paper) = Unit
            }
            var rotateBeforeRegistration = false
            var rotateBeforePublication = false
            val coordinator = CatalogMaintenanceCoordinator(
                installBackground = false, foregroundOwners = mutableSetOf(), scope = { this },
                maintenance = { lock }, settings = { JSONObject() }, library = port,
                hasActiveTasks = { false }, hasSelectedAggregate = { false }, readingGeneration = { 0L },
                pauseAggregatePreviews = {}, resumeAggregatePreviews = {}, enterAggregateBrowser = {},
                leaveAggregateBrowser = {}, retireAggregateBrowser = {}, executeAggregateBrowser = { _,_,_,_ -> JSONObject() },
                runTask = { _, gate, body ->
                    if (rotateBeforeRegistration) lock.withLock { dispatch.rotate() }
                    lock.withLock { gate(); jobs += dispatch.epoch }
                    body().also { if (rotateBeforePublication) lock.withLock { dispatch.rotate() } }
                },
                onCatalogCheckedAt = { checked += dispatch.epoch }, onNotice = {}, onRefresh = {},
                updatePeriodicSchedule = {}, elapsedRealtimeMillis = { 0L }, nowIso = { "checked" }
            )
            suspend fun sync() {
                val expected = dispatch.epoch
                coordinator.executeManualLibrarySync("library.sync") {
                    assertTrue(lock.isLocked)
                    dispatch.requireCurrent(expected)
                }
            }
            rotateBeforeRegistration = true
            assertTrue(runCatching { sync() }.exceptionOrNull() is IllegalArgumentException)
            assertTrue(jobs.isEmpty() && requests.isEmpty() && checked.isEmpty())
            rotateBeforeRegistration = false
            rotateBeforePublication = true
            val old = dispatch.epoch
            assertTrue(runCatching { sync() }.exceptionOrNull() is IllegalArgumentException)
            assertEquals(listOf(old), jobs)
            assertEquals(listOf(old), requests)
            assertTrue(checked.isEmpty())
            rotateBeforePublication = false
            sync()
            assertEquals(listOf(old, dispatch.epoch), jobs)
            assertEquals(jobs, requests)
            assertEquals(listOf(dispatch.epoch), checked)
        } finally { root.deleteRecursively() }
    }
}
