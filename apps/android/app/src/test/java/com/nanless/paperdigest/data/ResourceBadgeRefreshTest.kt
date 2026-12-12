package com.nanless.paperdigest.data

import com.nanless.paperdigest.protocols.ClientProtocols
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.nio.file.Files

class ResourceBadgeRefreshTest {
    private val a = BadgeVisit("workspace-1", "a".repeat(64), 1, false)
    private val b = a.copy(snapshotID = "b".repeat(64), generation = 2)

    @Test fun repeatedObserversShareOneRequestEvenIfTheFirstScreenLeaves() = runTest {
        val gate = ResourceBadgeRefresh<String>(backgroundScope)
        val started = CompletableDeferred<Unit>()
        val response = CompletableDeferred<String>()
        var calls = 0
        suspend fun read() = gate.request(a, { true }) {
            calls++
            started.complete(Unit)
            response.await()
        }
        val first = async { read() }
        started.await()
        first.cancelAndJoin()
        val observers = List(20) { async { read() } }
        response.complete("index")
        assertEquals(List(20) { "index" }, observers.awaitAll())
        assertEquals("index", read())
        assertEquals(1, calls)
    }

    @Test fun localDemoIsReadableBeforeAnyValidOnlineSnapshotAndOfflineNeverFetches() = runTest {
        val dir = Files.createTempDirectory("badge-visit-").toFile()
        try {
            val file = dir.resolve("articles/a.json")
            check(file.parentFile.mkdirs())
            file.writeText("""{"paperID":"paper","html":"<a class='audio-demo-cta-btn'>"}""")
            var requests = 0
            val repo = ResourceBadgesRepository(dir) { _, _ ->
                requests++
                HttpBytes(404, emptyMap(), byteArrayOf())
            }
            val gate = ResourceBadgeRefresh<ResourceBadgesResult>(backgroundScope)
            for (target in listOf(a.copy(snapshotID=""), a.copy(snapshotID="bundled-sample"),
                a.copy(snapshotID="unsynced"), a.copy(offline=true))) {
                assertEquals(setOf("paper"), repo.scanCachedAudioDemoPaperIds())
                assertNull(gate.request(target, { true }, repo::fetchIndex))
            }
            assertEquals(0, requests)
            assertEquals(1, repo.scannedFiles)
            repeat(5) { assertFalse(requireNotNull(gate.request(a, { true }, repo::fetchIndex)).available) }
            assertEquals(1, requests)
            assertEquals(1, repo.scannedFiles)
        } finally { dir.deleteRecursively() }
    }

    @Test fun oldSnapshotAndRestoredWorkspaceCannotPublishLateOrReuseEachOthersResults() = runTest {
        for (next in listOf(b, a.copy(workspaceEpoch="workspace-2", generation=2))) {
            var current = a
            var published = ""
            val gate = ResourceBadgeRefresh<String>(backgroundScope)
            val started = CompletableDeferred<Unit>()
            val response = CompletableDeferred<String>()
            var requests = 0
            suspend fun visit(target: BadgeVisit, fetch: suspend () -> String) {
                gate.request(target, { target == current }) {
                    requests++
                    fetch()
                }?.let { published = it }
            }
            val old = async { visit(a) {
                started.complete(Unit)
                withContext(NonCancellable) { response.await() }
            } }
            started.await()
            current = next
            visit(next) { "new" }
            response.complete("old")
            old.join()
            visit(a) { error("stale admission") }
            assertEquals("new", published)
            assertEquals(2, requests)
        }
    }

    @Test fun goingOfflineDuringFetchAndReturningOnlineCannotReplayOrRefetch() = runTest {
        val gate = ResourceBadgeRefresh<String>(backgroundScope)
        val started = CompletableDeferred<Unit>()
        val response = CompletableDeferred<String>()
        var current = a
        var published: String? = null
        val observer = async {
            published = gate.request(a, { current == a }) {
                started.complete(Unit)
                withContext(NonCancellable) { response.await() }
            }
        }
        started.await()
        current = a.copy(generation = 2, offline = true)
        assertNull(gate.request(current, { true }) { error("offline request") })
        current = a.copy(generation = 3)
        assertNull(gate.request(current, { true }) { error("second attempt") })
        response.complete("late")
        observer.join()
        assertNull(published)
    }

    @Test fun temporaryLossBeforeDispatchDoesNotConsumeTheFirstAttempt() = runTest {
        val gate = ResourceBadgeRefresh<String>(backgroundScope)
        var current = true
        val queued = async(start = CoroutineStart.UNDISPATCHED) {
            gate.request(a, { current }) { error("lost ownership before dispatch") }
        }
        current = false
        assertNull(queued.await())
        current = true
        assertEquals("first", gate.request(a, { current }) { "first" })
        assertEquals("first", gate.request(a, { current }) { error("duplicate") })
    }

    @Test fun rejectedResponseCannotBeReplayedAfterTemporaryLossOrPopulateOfflineCache() = runTest {
        val dir = Files.createTempDirectory("badge-late-").toFile()
        try {
            val gate = ResourceBadgeRefresh<ResourceBadgesResult>(backgroundScope)
            var current = true
            var calls = 0
            val repo = ResourceBadgesRepository(dir) { _, _ ->
                calls++
                current = false
                val index = ClientProtocols.record("paper-resource-badges-index")
                    .put("generatedAt", "2026-12-13T00:00:00Z")
                    .put("papers", JSONObject().put("old", JSONObject().put("hasCode", true)))
                HttpBytes(200, emptyMap(), index.toString().toByteArray())
            }
            assertNull(gate.request(a, { current }, repo::fetchIndex))
            current = true
            assertNull(gate.request(a, { current }, repo::fetchIndex))
            val offline = repo.load(forceRefresh = true, offlineMode = true)
            assertFalse(offline.available)
            assertTrue(offline.papers.isEmpty())
            assertEquals(1, calls)
        } finally { dir.deleteRecursively() }
    }

    @Test fun wrongOwnerAtDeliveryDropsCompletedResponseEvenBeforeNextObserverStarts() = runTest {
        val gate = ResourceBadgeRefresh<String>(backgroundScope)
        for (next in listOf(a.copy(offline=true), b, a.copy(generation=3))) {
            var current = a.copy(workspaceEpoch=next.toString())
            val original = current
            assertNull(gate.request(original, { current == original }) {
                current = next.copy(workspaceEpoch=original.workspaceEpoch)
                "late"
            })
        }
    }

    @Test fun transientFailureAndSnapshotRevisitDoNotSpendASecondRequest() = runTest {
        val gate = ResourceBadgeRefresh<String>(backgroundScope)
        var calls = 0
        suspend fun miss(target: BadgeVisit) = gate.request(target, { true }) { calls++; null }
        repeat(3) { assertNull(miss(a)) }
        assertNull(miss(b))
        assertNull(miss(a.copy(generation=3)))
        assertEquals(2, calls)
        assertNull(miss(a.copy(workspaceEpoch="workspace-2", generation=4)))
        assertEquals(3, calls)
    }
}
