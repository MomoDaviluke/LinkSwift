package com.linkswift.core.download

import kotlinx.coroutines.delay
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/**
 * Global token bucket shared by all active downloads. A rate of 0 means
 * unlimited. `setRate` takes effect immediately: accumulated tokens are clamped
 * to the new capacity and waiting loops re-read the current rate.
 */
class TokenBucketRateLimiter(
    initialRateBytesPerSec: Long = 0L,
    initialTokens: Double = 0.0,
    private val clockNanos: () -> Long = System::nanoTime,
    private val delayMs: suspend (Long) -> Unit = { millis -> if (millis > 0) delay(millis) }
) {
    private val lock = Any()
    private var rateBytesPerSec: Long = initialRateBytesPerSec.coerceAtLeast(0L)
    private var tokens: Double = 0.0
    private var lastRefillNanos: Long = clockNanos()

    init {
        synchronized(lock) {
            tokens = initialTokens.coerceAtLeast(0.0)
            if (rateBytesPerSec > 0) tokens = min(tokens, rateBytesPerSec.toDouble())
        }
    }

    val currentRateBytesPerSec: Long
        get() = synchronized(lock) { rateBytesPerSec }

    val isLimited: Boolean
        get() = synchronized(lock) { rateBytesPerSec > 0L }

    fun setRate(bytesPerSec: Long) {
        synchronized(lock) {
            val now = clockNanos()
            refillLocked(now, maxOf(rateBytesPerSec.toDouble(), 0.0))
            rateBytesPerSec = bytesPerSec.coerceAtLeast(0L)
            if (rateBytesPerSec > 0) {
                tokens = min(tokens, rateBytesPerSec.toDouble())
            }
            lastRefillNanos = now
        }
    }

    suspend fun acquire(bytes: Long) {
        if (bytes <= 0L) return
        val need = bytes.toDouble()
        while (true) {
            var waitMs = 0L
            synchronized(lock) {
                val rate = rateBytesPerSec
                if (rate <= 0L) return
                val now = clockNanos()
                val capacity = max(rate.toDouble(), need)
                refillLocked(now, capacity)
                if (tokens > capacity) tokens = capacity
                if (tokens >= need) {
                    tokens -= need
                    return
                }
                val missing = need - tokens
                val nanos = ceil(missing / rate.toDouble() * 1_000_000_000.0).toLong()
                waitMs = max(1L, ceil(nanos / 1_000_000.0).toLong()).coerceAtMost(MAX_WAIT_SLICE_MS)
            }
            delayMs(waitMs)
        }
    }

    private fun refillLocked(nowNanos: Long, capacity: Double) {
        val elapsed = nowNanos - lastRefillNanos
        if (elapsed <= 0L || rateBytesPerSec <= 0L) {
            lastRefillNanos = nowNanos
            return
        }
        val added = elapsed.toDouble() / 1_000_000_000.0 * rateBytesPerSec.toDouble()
        tokens = min(capacity, tokens + added)
        lastRefillNanos = nowNanos
    }

    private companion object {
        const val MAX_WAIT_SLICE_MS = 100L
    }
}
