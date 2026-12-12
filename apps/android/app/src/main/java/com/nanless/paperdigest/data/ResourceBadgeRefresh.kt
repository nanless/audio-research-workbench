package com.nanless.paperdigest.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async

/** A publication can recur after another snapshot. Only the current visit may publish. */
internal data class BadgeVisit(
    val workspaceEpoch: String,
    val snapshotID: String,
    val generation: Long,
    val offline: Boolean,
)

/** Owned by the application, so recreating a screen cannot restart a request. */
internal class ResourceBadgeRefresh<T>(private val scope: CoroutineScope) {
    private var workspace: String? = null
    private val attempted = mutableSetOf<String>()
    private var visit: BadgeVisit? = null
    private var pending: Deferred<T?>? = null

    private val published = Regex("[a-f0-9]{64}")

    suspend fun request(
        target: BadgeVisit,
        current: () -> Boolean,
        fetch: suspend () -> T?,
    ): T? {
        val work = synchronized(this) {
            if (!current()) return null
            if (visit != target) {
                pending?.cancel()
                pending = null
                visit = target
                if (workspace != target.workspaceEpoch) {
                    workspace = target.workspaceEpoch
                    attempted.clear()
                }
            }
            if (target.offline || !published.matches(target.snapshotID)) return null
            pending ?: scope.async(start = CoroutineStart.LAZY) {
                val owner = coroutineContext[Job]
                val admitted = synchronized(this@ResourceBadgeRefresh) {
                    when {
                        pending !== owner -> false
                        current() -> attempted.add(target.snapshotID)
                        else -> {
                            // No request started. A later observer can still try.
                            pending = null
                            false
                        }
                    }
                }
                if (admitted) fetch() else null
            }.also { pending = it }
        }
        val result = work.await()
        return synchronized(this) {
            if (pending !== work) return null
            if (!current()) {
                // Never replay a rejected response. Keep the actual attempt counted.
                pending = null
                return null
            }
            result
        }
    }
}
