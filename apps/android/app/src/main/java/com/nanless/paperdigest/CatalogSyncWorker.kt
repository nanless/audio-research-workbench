package com.nanless.paperdigest

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters

internal enum class CatalogWorkAction { SUCCESS, RETRY, FAILURE }

internal fun catalogWorkAction(outcome: CatalogOutcome, attempt: Int): CatalogWorkAction = when (outcome) {
    CatalogOutcome.TRANSIENT, CatalogOutcome.COOLING_DOWN ->
        if (attempt < 2) CatalogWorkAction.RETRY else CatalogWorkAction.FAILURE
    CatalogOutcome.FAILED -> CatalogWorkAction.FAILURE
    CatalogOutcome.CHECKED, CatalogOutcome.UPDATED, CatalogOutcome.NOT_DUE, CatalogOutcome.YIELDED ->
        CatalogWorkAction.SUCCESS
}

/** Fetches existing published results only; never starts the server's analysis pipeline. */
class CatalogSyncWorker(context: Context, parameters: WorkerParameters): CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result = try {
        val controller = (applicationContext as PaperDigestApplication).awaitController()
        val outcome = controller.catalogWorkerOutcome()
        val record = androidx.work.workDataOf("catalogOutcome" to outcome.name)
        when (catalogWorkAction(outcome, runAttemptCount)) {
            CatalogWorkAction.RETRY -> Result.retry()
            CatalogWorkAction.FAILURE -> Result.failure(record)
            CatalogWorkAction.SUCCESS -> Result.success(record)
        }
    } catch (cancelled: kotlinx.coroutines.CancellationException) { throw cancelled }
    catch (_: Exception) { Result.failure() }
}
