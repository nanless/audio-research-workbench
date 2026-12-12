package com.nanless.paperdigest

import android.os.SystemClock
import com.nanless.paperdigest.data.*
import com.nanless.paperdigest.ui.AggregateViewLease
import com.nanless.paperdigest.ui.ids
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/** Domain port decoupling catalog/aggregate background maintenance from Android Context/WorkManager. */
internal interface CatalogMaintenancePort {
    fun summary(): JSONObject
    suspend fun hasPublishedCatalogUpdate(): Boolean
    suspend fun sync(onProgress: (Int, Int, String) -> Unit): JSONObject
    fun aggregateStamp(): AggregateCatalogStamp
    suspend fun aggregateCatalog(): PublishedAggregateCatalog?
    suspend fun preloadAggregateDocument(
        id: String,
        expected: AggregateCatalogStamp,
        withCommitLock: suspend (() -> Unit) -> Unit,
    )
    fun papers(): List<Paper>
    suspend fun preloadArticle(paper: Paper)
}

/** Coordinates foreground priority draining, automatic catalog refresh probes, aggregate view leases, and preloading. */
internal class CatalogMaintenanceCoordinator(
    private val installBackground: Boolean,
    private val foregroundOwners: MutableSet<Any>,
    private val scope: () -> CoroutineScope,
    private val maintenance: () -> Mutex,
    private val settings: () -> JSONObject,
    private val library: CatalogMaintenancePort,
    private val hasActiveTasks: () -> Boolean,
    private val hasSelectedAggregate: () -> Boolean,
    private val readingGeneration: () -> Long,
    private val pauseAggregatePreviews: () -> Unit,
    private val resumeAggregatePreviews: () -> Unit,
    private val enterAggregateBrowser: () -> Unit,
    private val leaveAggregateBrowser: () -> Unit,
    private val retireAggregateBrowser: () -> Unit,
    private val executeAggregateBrowser: suspend (String, JSONObject, () -> Boolean, () -> Boolean) -> JSONObject,
    private val runTask: suspend (String, () -> Unit, suspend () -> JSONObject) -> JSONObject,
    private val onCatalogCheckedAt: (String) -> Unit,
    private val onNotice: (String) -> Unit,
    private val onRefresh: () -> Unit,
    private val updatePeriodicSchedule: (CatalogRefreshSettings) -> Unit,
    private val elapsedRealtimeMillis: () -> Long = { SystemClock.elapsedRealtime() },
    private val currentTimeMillis: () -> Long = { System.currentTimeMillis() },
    private val nowIso: () -> String = { now() },
) {
    val aggregateViewRevision = AtomicLong(0)
    val publishedPreload = AtomicReference<Job?>(null)
    val automaticCatalogJob = AtomicReference<Job?>(null)
    val catalogSyncAdmission = Mutex()

    private val articleReadLock = Any()
    private var articleReadBlockCount = 0
    private val activeArticleReadJobs = LinkedHashSet<Job>()

    fun isArticleReadBlocked(): Boolean = synchronized(articleReadLock) { articleReadBlockCount > 0 }

    fun hasActiveArticleReadJobs(): Boolean = synchronized(articleReadLock) {
        activeArticleReadJobs.any { !it.isCompleted }
    }

    fun <T> commitArticleReadAdmission(
        producer: Job?,
        canCommit: () -> Boolean,
        commit: () -> T,
    ): T? {
        val committed = synchronized(articleReadLock) {
            if (articleReadBlockCount > 0 || !canCommit()) return null
            val result = commit()
            if (producer != null) activeArticleReadJobs.add(producer)
            result
        }
        producer?.invokeOnCompletion {
            synchronized(articleReadLock) { activeArticleReadJobs.remove(producer) }
        }
        return committed
    }

    suspend fun drainArticleReadJobs() {
        val current = currentCoroutineContext()[Job]
        while (true) {
            val snapshot = synchronized(articleReadLock) {
                activeArticleReadJobs.filter { it !== current }
            }
            if (snapshot.isEmpty()) return
            for (job in snapshot) {
                job.cancelAndJoin()
            }
            synchronized(articleReadLock) {
                activeArticleReadJobs.removeAll { it.isCompleted }
            }
        }
    }

    suspend fun <T> withExclusiveArticleReadDrain(block: suspend () -> T): T {
        synchronized(articleReadLock) { articleReadBlockCount += 1 }
        try {
            drainArticleReadJobs()
            return block()
        } finally {
            synchronized(articleReadLock) { articleReadBlockCount -= 1 }
        }
    }

    private val automaticCatalogPolicy = CatalogRefreshPolicy()
    private val foregroundCatalogIntervalMillis = 60_000L
    @Volatile private var lastCatalogCheckElapsed: Long? = null
    private val foregroundOperations = AtomicInteger(0)
    private val readingViewOwners = Collections.newSetFromMap(ConcurrentHashMap<Any, Boolean>())
    private var scheduledCatalogSettings: CatalogRefreshSettings? = null
    @Volatile private var preloadedCatalog: AggregateCatalogStamp? = null
    private val aggregateImageJobs = ConcurrentHashMap.newKeySet<Job>()

    fun workspaceRestored() {
        preloadedCatalog = null
        if (installBackground) {
            scheduleCatalog()
        }
    }

    fun catalogProbeDue(): Boolean {
        val last = lastCatalogCheckElapsed ?: return true
        return elapsedRealtimeMillis() - last >= foregroundCatalogIntervalMillis
    }

    fun catalogCheckCompleted() {
        lastCatalogCheckElapsed = elapsedRealtimeMillis()
        automaticCatalogPolicy.completed()
        onCatalogCheckedAt(nowIso())
    }

    fun onValidatedNetworkAvailable() {
        lastCatalogCheckElapsed = null
        scope().launch { scheduleAutomaticCatalogCheck() }
    }

    fun startPeriodicProbeLoop() {
        scope().launch {
            while (isActive) {
                delay(foregroundCatalogIntervalMillis)
                scheduleAutomaticCatalogCheck()
            }
        }
    }

    fun cancelPublishedPreload() {
        publishedPreload.get()?.cancel()
    }

    suspend fun drainBackground(reference: AtomicReference<Job?>) {
        val job = reference.get() ?: return
        if (job === currentCoroutineContext()[Job]) return
        job.cancelAndJoin()
        reference.compareAndSet(job, null)
    }

    suspend fun giveForegroundPriority() {
        drainBackground(automaticCatalogJob)
        drainBackground(publishedPreload)
        drainArticleReadJobs()
    }

    fun isForegroundCommand(command: String): Boolean =
        command !in setOf("app.bootstrap", "personal.reading", "zotero.state", "cloud.state")

    fun beginForegroundOperation(command: String): Boolean {
        val prioritized = isForegroundCommand(command)
        if (prioritized) foregroundOperations.incrementAndGet()
        return prioritized
    }

    fun finishForegroundOperation(command: String) {
        if (foregroundOperations.decrementAndGet() == 0 && command != "jobs.cancel") {
            scheduleAutomaticCatalogCheck()
        }
    }

    fun readingViewVisible(owner: Any, visible: Boolean) {
        if (visible) readingViewOwners.add(owner)
        else if (readingViewOwners.remove(owner) && readingViewOwners.isEmpty()) scheduleAutomaticCatalogCheck()
    }

    fun foregroundStarted(owner: Any) {
        if (!installBackground || !foregroundOwners.add(owner)) return
        scheduleAutomaticCatalogCheck()
    }

    fun foregroundStopped(owner: Any) {
        foregroundOwners.remove(owner)
    }

    private fun automaticCatalogInputs(): Triple<CatalogRefreshSettings, Boolean, String?> {
        val refreshSettings = CatalogRefreshSettings.from(settings())
        val summary = library.summary()
        val hasCatalog = summary.optString("snapshotID") !in setOf("", "unsynced", "bundled-sample") &&
            summary.optInt("paperCount") > 0
        return Triple(refreshSettings, hasCatalog, summary.nullableString("syncedAt"))
    }

    fun scheduleAutomaticCatalogCheck() {
        if (!installBackground || foregroundOwners.isEmpty() || foregroundOperations.get() > 0 ||
            hasActiveTasks() || readingViewOwners.isNotEmpty() || hasSelectedAggregate() ||
            hasActiveArticleReadJobs()
        ) return
        val input = automaticCatalogInputs()
        if (!automaticCatalogPolicy.eligible(input.first, input.second, input.third, currentTimeMillis(), catalogProbeDue())) return
        lateinit var work: Job
        work = scope().launch(start = CoroutineStart.LAZY) { performAutomaticCatalogSync(1_500, work) }
        if (automaticCatalogJob.compareAndSet(null, work)) work.start() else work.cancel()
    }

    suspend fun performAutomaticCatalogSync(initialDelayMillis: Long = 0, registeredOwner: Job? = null): Boolean =
        catalogOutcome(initialDelayMillis, registeredOwner) in setOf(CatalogOutcome.CHECKED, CatalogOutcome.UPDATED)

    // 旧调度或前台刚失败时，后台可能提前唤醒。等待期间不持有目录锁或任务名额。
    suspend fun catalogWorkerOutcome(wait: suspend (Long) -> Unit = { delay(it) }): CatalogOutcome {
        val outcome = catalogOutcome()
        if (outcome != CatalogOutcome.COOLING_DOWN) return outcome
        val remaining = automaticCatalogPolicy.remainingCooldownMillis(currentTimeMillis())
        if (remaining > 0L) wait(remaining)
        currentCoroutineContext().ensureActive()
        return catalogOutcome()
    }

    suspend fun catalogOutcome(initialDelayMillis: Long = 0, registeredOwner: Job? = null): CatalogOutcome =
        withContext(Dispatchers.IO) {
            val job = registeredOwner ?: currentCoroutineContext()[Job]!!
            if (registeredOwner == null) {
                if (!automaticCatalogJob.compareAndSet(null, job)) return@withContext CatalogOutcome.YIELDED
            } else if (automaticCatalogJob.get() !== registeredOwner) {
                return@withContext CatalogOutcome.YIELDED
            }
            var admitted = false
            var previewsPaused = false
            var attempt: Long? = null
            try {
                if (initialDelayMillis > 0) delay(initialDelayMillis)
                if (initialDelayMillis > 0 && foregroundOwners.isEmpty()) return@withContext CatalogOutcome.YIELDED
                if (foregroundOwners.isNotEmpty() && (readingViewOwners.isNotEmpty() || hasSelectedAggregate())) return@withContext CatalogOutcome.YIELDED
                if (foregroundOperations.get() > 0 || hasActiveTasks() || hasActiveArticleReadJobs()) return@withContext CatalogOutcome.YIELDED
                if (!catalogSyncAdmission.tryLock()) return@withContext CatalogOutcome.YIELDED
                admitted = true
                val input = automaticCatalogInputs()
                val nowMillis = currentTimeMillis()
                val probe = initialDelayMillis > 0 && catalogProbeDue()
                val fullSync = CatalogRefreshPolicy.due(input.second, input.third, input.first.hours, nowMillis)
                if (input.first.offline || (!fullSync && !probe)) return@withContext CatalogOutcome.NOT_DUE
                attempt = automaticCatalogPolicy.begin(input.first, input.second, input.third, nowMillis, probe)
                    ?: return@withContext CatalogOutcome.COOLING_DOWN
                fun requireOnline() {
                    if (settings().optBoolean("offlineMode")) throw CatalogProbeOffline()
                }
                requireOnline()
                if (!fullSync && !library.hasPublishedCatalogUpdate()) {
                    currentCoroutineContext().ensureActive()
                    requireOnline()
                    catalogCheckCompleted()
                    return@withContext CatalogOutcome.CHECKED
                }
                drainBackground(publishedPreload)
                currentCoroutineContext().ensureActive()
                pauseAggregatePreviews()
                previewsPaused = true
                val before = library.summary().optString("snapshotID")
                val synced = runTask("library.sync.automatic", {}) {
                    maintenance().withLock {
                        withExclusiveArticleReadDrain {
                            currentCoroutineContext().ensureActive()
                            requireOnline()
                            library.sync { _, _, message -> onNotice(message) }
                        }
                    }
                }
                catalogCheckCompleted()
                schedulePublishedPreload()
                if (synced.optString("snapshotID", before) == before) CatalogOutcome.CHECKED else CatalogOutcome.UPDATED
            } catch (_: CatalogProbeOffline) {
                automaticCatalogPolicy.cancelled(attempt)
                CatalogOutcome.NOT_DUE
            } catch (cancelled: CancellationException) {
                automaticCatalogPolicy.cancelled(attempt)
                throw cancelled
            } catch (failure: Exception) {
                onNotice("自动检查未完成，保留原目录。请检查连接或稍后手动同步。")
                catalogFailure(failure)
            } finally {
                if (previewsPaused) resumeAggregatePreviews()
                if (admitted) catalogSyncAdmission.unlock()
                automaticCatalogJob.compareAndSet(job, null)
            }
        }

    suspend fun executeManualLibrarySync(command: String, requireCurrent: () -> Unit): JSONObject {
        if (!catalogSyncAdmission.tryLock()) return JSONObject().put("status", "sync-in-progress")
        return try {
            // runTask 在登记任务的维护锁内执行 requireCurrent。归还任务后可能已换库。
            runTask(command, requireCurrent) {
                maintenance().withLock {
                    requireCurrent()
                    withExclusiveArticleReadDrain {
                        library.sync { _, _, message -> onNotice(message) }
                    }
                }
            }.also {
                maintenance().withLock {
                    requireCurrent()
                    catalogCheckCompleted()
                    schedulePublishedPreload()
                }
            }
        } finally {
            catalogSyncAdmission.unlock()
        }
    }

    fun schedulePublishedPreload() {
        val expected = library.aggregateStamp()
        if (settings().optBoolean("offlineMode") || preloadedCatalog == expected || publishedPreload.get()?.isCompleted == false) return
        val work = scope().launch(start = CoroutineStart.LAZY) {
            try {
                val catalog = maintenance().withLock { library.aggregateCatalog() } ?: return@launch
                val records = workbenchAggregateOrder(catalog.records)
                val targets = (
                    records.filter { it.kind == "daily" }.take(2) +
                        records.filter { workbenchConferenceDirectory(it) }.take(1) +
                        records.filter { it.kind == "conference" && !workbenchConferenceTask(it) }.take(1)
                    ).distinctBy { it.id }
                for (record in targets) {
                    ensureActive()
                    if (library.aggregateStamp() != expected || settings().optBoolean("offlineMode")) return@launch
                    try {
                        library.preloadAggregateDocument(record.id, expected) { commit ->
                            maintenance().withLock { ensureActive(); commit() }
                        }
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        /* Optional prefetch never grants display or overwrites the last readable version. */
                    }
                }
                val retired = library.summary().ids("missingFromLatest").toSet()
                val latest = library.papers().asSequence()
                    .filter { it.sourceKind != "local" && it.blogURL.isNotBlank() && it.id !in retired }
                    .sortedByDescending { it.date }
                    .take(2)
                    .toList()
                for (paper in latest) {
                    ensureActive()
                    if (library.aggregateStamp() != expected || settings().optBoolean("offlineMode")) return@launch
                    try {
                        maintenance().withLock {
                            ensureActive()
                            require(library.aggregateStamp() == expected && !settings().optBoolean("offlineMode"))
                            library.preloadArticle(paper)
                        }
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        /* Explicit reads keep their own visible errors. */
                    }
                }
                if (library.aggregateStamp() == expected) preloadedCatalog = expected
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                /* Foreground reads retain their normal visible errors. */
            } finally {
                publishedPreload.compareAndSet(currentCoroutineContext()[Job], null)
            }
        }
        val old = publishedPreload.get()
        if (old?.isCompleted == false || !publishedPreload.compareAndSet(old, work)) work.cancel() else work.start()
    }

    @Synchronized
    fun scheduleCatalog() {
        if (!installBackground) return
        val next = CatalogRefreshSettings.from(settings())
        if (scheduledCatalogSettings == next) return
        updatePeriodicSchedule(next)
        scheduledCatalogSettings = next
    }

    suspend fun <T> trackAggregateImage(block: suspend () -> T): T {
        val job = currentCoroutineContext()[Job]!!
        aggregateImageJobs.add(job)
        return try {
            block()
        } finally {
            aggregateImageJobs.remove(job)
        }
    }

    fun cancelAggregateImages() {
        aggregateImageJobs.toList().forEach {
            it.cancel(CancellationException("已切换阅读，停止原页图片等待"))
        }
    }

    fun captureAggregateView(): AggregateViewLease =
        AggregateViewLease(aggregateViewRevision.get(), readingGeneration())

    fun enterAggregateView() {
        aggregateViewRevision.incrementAndGet()
        enterAggregateBrowser()
    }

    fun leaveAggregateView() {
        cancelPublishedPreload()
        cancelAggregateImages()
        aggregateViewRevision.incrementAndGet()
        leaveAggregateBrowser()
    }

    fun retireAggregateView() {
        cancelAggregateImages()
        aggregateViewRevision.incrementAndGet()
        retireAggregateBrowser()
    }

    suspend fun executeAggregateInView(command: String, payload: JSONObject, lease: AggregateViewLease): JSONObject {
        if (captureAggregateView() != lease) return JSONObject().put("status", "not-adopted")
        foregroundOperations.incrementAndGet()
        try {
            giveForegroundPriority()
            if (captureAggregateView() != lease) return JSONObject().put("status", "not-adopted")
            if (command != "aggregate.list") cancelPublishedPreload()
            if (command in setOf("aggregate.select", "aggregate.resume", "aggregate.back", "aggregate.close", "aggregate.list", "aggregate.refresh", "aggregate.cached", "aggregate.link")) {
                cancelAggregateImages()
            }
            val viewGuard = { aggregateViewRevision.get() == lease.navigationEpoch }
            val claimGuard = { readingGeneration() == lease.readingEpoch }
            if (command == "aggregate.close") return executeAggregateBrowser(command, payload.copy(), viewGuard, claimGuard)
            return withContext(Dispatchers.IO) {
                val result = executeAggregateBrowser(command, payload.copy(), viewGuard, claimGuard)
                onRefresh()
                if (command == "aggregate.list" && result.optString("status") == "index-ready") {
                    schedulePublishedPreload()
                }
                result
            }
        } finally {
            finishForegroundOperation(command)
        }
    }
}

internal enum class CatalogOutcome { YIELDED, NOT_DUE, COOLING_DOWN, CHECKED, UPDATED, TRANSIENT, FAILED }

internal fun catalogFailure(error: Exception): CatalogOutcome {
    val transient = when (error) {
        is PublishedHttpStatus -> error.status in setOf(408, 429, 500, 502, 503, 504)
        is AppFailure -> error.category in setOf("transport", "dns")
        is java.net.SocketTimeoutException, is java.net.ConnectException, is java.net.UnknownHostException -> true
        else -> false
    }
    return if (transient) CatalogOutcome.TRANSIENT else CatalogOutcome.FAILED
}
