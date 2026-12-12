package com.nanless.paperdigest

import java.time.Instant
import java.time.temporal.ChronoUnit

/** Scheduling hints only. These values never grant catalog or reading-source eligibility. */
internal data class CatalogRefreshSettings(val offline: Boolean, val hours: Long) {
    companion object {
        fun from(settings: org.json.JSONObject) = CatalogRefreshSettings(
            settings.optBoolean("offlineMode"), settings.optLong("syncHours", 12).coerceIn(1, 168))
    }
}

internal class CatalogRefreshPolicy(private val failureCooldownMillis: Long = FAILURE_COOLDOWN_MILLIS) {
    private data class Attempt(val token: Long, val atMillis: Long)
    private var lastAttempt: Attempt? = null
    private var sequence = 0L

    @Synchronized
    fun eligible(settings: CatalogRefreshSettings, hasCatalog: Boolean, syncedAt: String?, nowMillis: Long, probeDue: Boolean = false): Boolean {
        if (settings.offline || (!probeDue && !due(hasCatalog, syncedAt, settings.hours, nowMillis))) return false
        return remainingCooldownMillis(nowMillis) == 0L
    }

    @Synchronized
    fun remainingCooldownMillis(nowMillis: Long): Long {
        val previous = lastAttempt ?: return 0L
        if (nowMillis < previous.atMillis) return 0L
        return (failureCooldownMillis - (nowMillis - previous.atMillis)).coerceAtLeast(0L)
    }

    @Synchronized
    fun begin(settings: CatalogRefreshSettings, hasCatalog: Boolean, syncedAt: String?, nowMillis: Long, probeDue: Boolean = false): Long? {
        if (!eligible(settings, hasCatalog, syncedAt, nowMillis, probeDue)) return null
        val attempt = Attempt(++sequence, nowMillis); lastAttempt = attempt
        return attempt.token
    }

    /** A foreground action yielding the network is not a failed attempt or a new cooldown. */
    @Synchronized fun cancelled(token: Long?) { if (token != null && lastAttempt?.token == token) lastAttempt = null }
    @Synchronized fun completed() { lastAttempt = null }

    companion object {
        const val FAILURE_COOLDOWN_MILLIS = 5 * 60_000L

        fun due(hasCatalog: Boolean, syncedAt: String?, hours: Long, nowMillis: Long): Boolean {
            if (!hasCatalog) return true
            val now = Instant.ofEpochMilli(nowMillis)
            val saved = try { Instant.parse(syncedAt ?: return true) } catch (_: Exception) { return true }
            // Clock changes must not leave the library permanently "fresh" in the future.
            if (saved.isAfter(now)) return true
            return try { !saved.plus(hours.coerceIn(1, 168), ChronoUnit.HOURS).isAfter(now) }
            catch (_: Exception) { true }
        }
    }
}
