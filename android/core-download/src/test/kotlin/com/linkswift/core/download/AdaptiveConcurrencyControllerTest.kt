package com.linkswift.core.download

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AdaptiveConcurrencyControllerTest {
    @Test
    fun disabledControllerAlwaysUsesMaxThreadsAndIgnoresSignals() {
        val controller = AdaptiveConcurrencyController(
            AdaptiveConcurrencyOptions(enabled = false, maxThreads = 24)
        )
        assertEquals(24, controller.targetThreads())
        assertEquals(24, controller.onSample(100_000.0, 24, true, false))
        assertEquals(24, controller.onSignal(ConcurrencyEvent.Throttle(5_000)))
        assertEquals(0, controller.throttleCount())
        assertEquals(0L, controller.staggerDelayMs(10))
    }

    @Test
    fun initialThreadsAreClampedAndStaggerGrowsByBatch() {
        val controller = AdaptiveConcurrencyController(
            AdaptiveConcurrencyOptions(enabled = true, maxThreads = 8, initialThreads = 0)
        )
        assertEquals(2, controller.targetThreads())
        assertEquals(0L, controller.staggerDelayMs(0))
        assertEquals(0L, controller.staggerDelayMs(3))
        assertEquals(25L, controller.staggerDelayMs(4))
        assertEquals(50L, controller.staggerDelayMs(8))

        val defaultInitial = AdaptiveConcurrencyController(
            AdaptiveConcurrencyOptions(enabled = true, maxThreads = 24)
        )
        assertEquals(12, defaultInitial.targetThreads())
    }

    @Test
    fun rampsUpOnGainsThenHoldsInSteadyState() {
        var now = 0L
        val controller = AdaptiveConcurrencyController(
            AdaptiveConcurrencyOptions(
                enabled = true,
                maxThreads = 32,
                initialThreads = 12,
                stepUp = 4,
                sampleIntervalMs = 1_000L,
                now = { now }
            )
        )
        assertEquals(16, controller.onSample(100_000.0, 12, true, false))
        assertEquals(16, controller.targetThreads())

        now = 1_000L
        controller.onSample(120_000.0, 16, true, false)
        assertEquals(20, controller.targetThreads())

        now = 2_000L
        controller.onSample(135_000.0, 20, true, false)
        assertEquals(24, controller.targetThreads())

        // Marginal gains below holdGainRatio accumulate until the controller holds.
        now = 3_000L
        controller.onSample(134_000.0, 24, true, false)
        now = 4_000L
        controller.onSample(133_000.0, 24, true, false)
        assertEquals(24, controller.targetThreads())

        // Once steady, no ramp happens until a probe window and sustained gain.
        now = 5_000L
        controller.onSample(500_000.0, 24, true, false)
        assertEquals(24, controller.targetThreads())
    }

    @Test
    fun throttleBacksOffImmediatelyAndDebouncesRepeatedSignals() {
        var now = 0L
        val controller = AdaptiveConcurrencyController(
            AdaptiveConcurrencyOptions(
                enabled = true,
                maxThreads = 32,
                initialThreads = 16,
                backoffFactor = 0.6,
                cooldownMs = 5_000L,
                now = { now }
            )
        )
        val afterThrottle = controller.onSignal(ConcurrencyEvent.Throttle(0))
        assertEquals(9, afterThrottle)
        assertEquals(1, controller.throttleCount())

        now = 200L
        assertEquals(9, controller.onSignal(ConcurrencyEvent.Throttle(0)))
        assertEquals(1, controller.throttleCount())

        now = 1_500L
        assertEquals(5, controller.onSignal(ConcurrencyEvent.ResetStorm))
        assertEquals(2, controller.throttleCount())
    }

    @Test
    fun respectsMinimumFloorAndClampsRetryAfterCooldown() {
        var now = 0L
        val controller = AdaptiveConcurrencyController(
            AdaptiveConcurrencyOptions(
                enabled = true,
                maxThreads = 4,
                initialThreads = 2,
                backoffFactor = 0.6,
                cooldownMs = 10_000L,
                now = { now }
            )
        )
        assertEquals(2, controller.onSignal(ConcurrencyEvent.Throttle(60_000)))
        assertEquals(1, controller.throttleCount())

        // Inside cooldown samples are ignored.
        now = 5_000L
        assertEquals(2, controller.onSample(100_000.0, 2, true, false))

        now = 60_001L
        val afterCooldown = controller.onSample(100_000.0, 2, true, false)
        assertEquals(4, afterCooldown)
        assertTrue(controller.targetThreads() <= 4)
    }

    @Test
    fun setMaxThreadsUpdatesDisabledAndEnabledBounds() {
        val enabled = AdaptiveConcurrencyController(
            AdaptiveConcurrencyOptions(enabled = true, maxThreads = 32, initialThreads = 24)
        )
        assertEquals(16, enabled.setMaxThreads(16))
        assertEquals(16, enabled.targetThreads())
        assertEquals(16, enabled.setMaxThreads(128).coerceAtMost(64))

        val disabled = AdaptiveConcurrencyController(
            AdaptiveConcurrencyOptions(enabled = false, maxThreads = 8)
        )
        assertEquals(4, disabled.setMaxThreads(4))
        assertEquals(4, disabled.targetThreads())
    }
}
