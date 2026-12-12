package com.nanless.paperdigest

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters

/** Fetches existing published results only; never starts the server's analysis pipeline. */
class CatalogSyncWorker(context: Context, parameters: WorkerParameters): CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result = try {
        val controller = (applicationContext as PaperDigestApplication).awaitController()
        val outcome = controller.catalogWorkerOutcome()
        val record = androidx.work.workDataOf("catalogOutcome" to outcome.name)
        when (outcome) {
            CatalogOutcome.TRANSIENT -> if (runAttemptCount < 2) Result.retry() else Result.failure(record)
            CatalogOutcome.FAILED -> Result.failure(record)
            else -> Result.success(record)
        }
    } catch (cancelled: kotlinx.coroutines.CancellationException) { throw cancelled }
    catch (_: Exception) { Result.failure() }
}
