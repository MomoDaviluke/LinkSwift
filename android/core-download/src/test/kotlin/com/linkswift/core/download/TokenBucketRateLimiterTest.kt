package com.linkswift.core.download

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TokenBucketRateLimiterTest {
    private class FakeClock {
        var nanos = 0L
        fun advanceMs(ms: Long) {
            nanos += ms * 1_000_000L
        }
        val elapsedMs: Long get() = nanos / 1_000_000L
    }

    private fun limiter(clock: FakeClock, rate: Long, tokens: Double = 0.0): TokenBucketRateLimiter =
        TokenBucketRateLimiter(
            initialRateBytesPerSec = rate,
            initialTokens = tokens,
            clockNanos = { clock.nanos },
            delayMs = { ms -> clock.advanceMs(ms) }
        )

    @Test
    fun unlimitedModeReturnsImmediately() = runBlocking {
        val clock = FakeClock()
        val bucket = limiter(clock, 0L)
        assertFalse(bucket.isLimited)
        bucket.acquire(10_000_000L)
        assertEquals(0L, clock.elapsedMs)
    }

    @Test
    fun waitsForTokensAtConfiguredRate() = runBlocking {
        val clock = FakeClock()
        val bucket = limiter(clock, 1_000L)
        assertTrue(bucket.isLimited)
        bucket.acquire(1_500L)
        assertEquals(1_500L, clock.elapsedMs)
        val before = clock.elapsedMs
        bucket.acquire(500L)
        assertEquals(before + 500L, clock.elapsedMs)
    }

    @Test
    fun focusLimitTakesEffectImmediatelyAndRestoresUnlimited() = runBlocking {
        val clock = FakeClock()
        val bucket = limiter(clock, 10_000L, tokens = 10_000.0)
        bucket.setRate(1_000L)
        bucket.acquire(2_000L)
        assertEquals(1_000L, clock.elapsedMs)

        val before = clock.elapsedMs
        bucket.setRate(0L)
        bucket.acquire(500_000L)
        assertEquals(before, clock.elapsedMs)
        assertFalse(bucket.isLimited)
    }

    @Test
    fun raisingRateSpeedsUpWaitingAcquire() = runBlocking {
        val clock = FakeClock()
        val bucket = limiter(clock, 1_000L)
        bucket.acquire(500L)
        assertEquals(500L, clock.elapsedMs)
        bucket.setRate(5_000L)
        val before = clock.elapsedMs
        bucket.acquire(2_000L)
        assertEquals(before + 400L, clock.elapsedMs)
    }
}
