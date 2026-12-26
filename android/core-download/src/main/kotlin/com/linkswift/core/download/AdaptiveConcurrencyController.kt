package com.linkswift.core.download

import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sign

sealed interface ConcurrencyEvent {
    /** 429 / 503 / concurrent 403. */
    data class Throttle(val retryAfterMs: Long? = null) : ConcurrencyEvent
    /** Short-window multi-stream ECONNRESET / ETIMEDOUT. */
    data object ResetStorm : ConcurrencyEvent
}

data class AdaptiveConcurrencyOptions(
    val enabled: Boolean = true,
    val maxThreads: Int = 16,
    val initialThreads: Int? = null,
    val stepUp: Int = 4,
    val sampleIntervalMs: Long = 2_000L,
    val minGainRatio: Double = 0.08,
    val holdGainRatio: Double = 0.05,
    val backoffFactor: Double = 0.6,
    val cooldownMs: Long = 15_000L,
    val now: () -> Long = { System.currentTimeMillis() }
)

/**
 * Kotlin port of desktop `adaptive-concurrency.ts`. The target is a ceiling for
 * the next worker burst, not an instantaneous jump: the controller ramps up on
 * throughput gains, backs off immediately on throttle/reset signals, holds in a
 * steady state and periodically re-probes.
 */
class AdaptiveConcurrencyController(options: AdaptiveConcurrencyOptions) {
    private enum class State { RAMP_UP, STEADY }

    private data class Trial(val previous: Int, var firstBps: Double? = null)

    private val enabled: Boolean = options.enabled
    private var maxThreads: Int = normalizeMaxThreads(options.maxThreads)
    private var targetThreads: Int
    private val stepUp: Int = if (options.stepUp >= 1) options.stepUp else 4
    private val sampleIntervalMs: Long = options.sampleIntervalMs.coerceAtLeast(0L)
    private val minGainRatio: Double = options.minGainRatio
    private val holdGainRatio: Double = options.holdGainRatio
    private val backoffFactor: Double = options.backoffFactor.coerceIn(0.1, 0.99)
    private val cooldownMs: Long = options.cooldownMs.coerceAtLeast(0L)
    private val now: () -> Long = options.now

    private var state: State = State.RAMP_UP
    private var throttleCountValue: Int = 0
    private var lowGainStreak: Double = 0.0
    private var baselineBps: Double? = null
    private var lastSampleAt: Double = Double.NEGATIVE_INFINITY
    private var cooldownUntil: Double = Double.NEGATIVE_INFINITY
    private var lastBackoffAt: Double = Double.NEGATIVE_INFINITY
    private var pendingCooldownProbe: Boolean = false
    private var nextProbeAt: Double = Double.POSITIVE_INFINITY
    private var changeDirection: Int = 0
    private var trial: Trial? = null

    init {
        targetThreads = if (!enabled) {
            maxThreads
        } else {
            val defaultInitial = min(maxThreads, 12)
            val rawInitial = options.initialThreads ?: defaultInitial
            rawInitial.coerceIn(minFloor(), maxThreads)
        }
    }

    private fun minFloor(): Int = min(maxThreads, 2)

    private fun normalizeMaxThreads(raw: Int): Int = raw.coerceIn(1, MAX_THREADS_LIMIT)

    @Synchronized
    fun targetThreads(): Int = targetThreads

    @Synchronized
    fun throttleCount(): Int = throttleCountValue

    @Synchronized
    fun staggerDelayMs(workerIndex: Int): Long {
        if (!enabled) return 0L
        val index = max(0, workerIndex)
        return (index / STAGGER_BATCH_SIZE) * STAGGER_STEP_MS
    }

    private fun hold(currentNow: Long, speed: Double, delay: Long = RECHECK_MS) {
        state = State.STEADY
        baselineBps = speed
        lowGainStreak = 0.0
        changeDirection = 0
        nextProbeAt = currentNow.toDouble() + delay
        trial = null
    }

    @Synchronized
    fun onSample(
        totalBytesPerSec: Double,
        activeWorkers: Int,
        hasPendingWork: Boolean,
        speedLimited: Boolean,
        hasRecentProgress: Boolean = true
    ): Int {
        if (!enabled) return targetThreads

        val currentNow = now()
        if (lastSampleAt != Double.NEGATIVE_INFINITY && currentNow - lastSampleAt < sampleIntervalMs) {
            return targetThreads
        }
        if (currentNow < cooldownUntil) return targetThreads

        val throughput = if (totalBytesPerSec.isFinite()) max(0.0, totalBytesPerSec) else 0.0
        if (speedLimited || !hasPendingWork || activeWorkers <= 0 || !hasRecentProgress) {
            lastSampleAt = currentNow.toDouble()
            changeDirection = 0
            if (trial != null) {
                targetThreads = trial!!.previous
                hold(currentNow, baselineBps ?: throughput, FAILED_RECHECK_MS)
            }
            return targetThreads
        }

        lastSampleAt = currentNow.toDouble()

        val currentBaseline = baselineBps
        if (state == State.STEADY && currentBaseline != null) {
            val currentTrial = trial
            if (currentTrial != null) {
                if (currentTrial.firstBps == null) {
                    currentTrial.firstBps = throughput
                    return targetThreads
                }
                val sustained = min(currentTrial.firstBps!!, throughput)
                if (sustained < currentBaseline * (1 + minGainRatio)) {
                    targetThreads = currentTrial.previous
                    hold(currentNow, currentBaseline, FAILED_RECHECK_MS)
                    return targetThreads
                }
                baselineBps = (currentTrial.firstBps!! + throughput) / 2.0
                trial = null
                state = State.RAMP_UP
                targetThreads = min(maxThreads, targetThreads + stepUp)
                return targetThreads
            }
            if (throughput < MIN_PROBE_THROUGHPUT_BPS ||
                targetThreads >= maxThreads ||
                activeWorkers != targetThreads
            ) {
                changeDirection = 0
                return targetThreads
            }
            val delta = throughput - currentBaseline
            val direction = if (abs(delta) >= currentBaseline * 0.25) delta.sign.toInt() else 0
            val changed = direction != 0 && direction == changeDirection
            changeDirection = direction
            if (currentNow >= nextProbeAt || changed) {
                trial = Trial(targetThreads)
                baselineBps = throughput
                targetThreads = min(maxThreads, targetThreads + stepUp)
            }
            return targetThreads
        }

        if (currentBaseline == null) {
            if (throughput <= 0.0) return targetThreads
            baselineBps = throughput
            if (pendingCooldownProbe) {
                pendingCooldownProbe = false
                if (throughput >= MIN_PROBE_THROUGHPUT_BPS && targetThreads < maxThreads) {
                    targetThreads = min(maxThreads, targetThreads + stepUp)
                }
            } else if (targetThreads < INITIAL_RAMP_THRESHOLD && targetThreads < maxThreads) {
                targetThreads = min(maxThreads, targetThreads + stepUp)
            }
            return targetThreads
        }

        val gainRatio = if (currentBaseline > 0) {
            (throughput - currentBaseline) / currentBaseline
        } else if (throughput > 0) {
            1.0
        } else {
            0.0
        }

        if (gainRatio >= minGainRatio ||
            (targetThreads < INITIAL_RAMP_THRESHOLD && throttleCountValue == 0 && throughput > 0)
        ) {
            lowGainStreak = 0.0
            baselineBps = max(currentBaseline, throughput)
            targetThreads = min(maxThreads, targetThreads + stepUp)
        } else {
            // Give marginal gains four samples to settle instead of waiting forever.
            lowGainStreak += if (gainRatio < holdGainRatio) 1.0 else 0.5
            if (lowGainStreak >= 2) {
                hold(currentNow, throughput)
            }
        }
        return targetThreads
    }

    @Synchronized
    fun onSignal(event: ConcurrencyEvent): Int {
        if (!enabled) return targetThreads
        val currentNow = now()
        val rawCooldown = if (event is ConcurrencyEvent.Throttle && event.retryAfterMs != null) {
            max(cooldownMs, event.retryAfterMs)
        } else {
            cooldownMs
        }
        val effectiveCooldown = rawCooldown.coerceIn(MIN_COOLDOWN_MS, MAX_COOLDOWN_MS)
        cooldownUntil = max(cooldownUntil, currentNow.toDouble() + effectiveCooldown)

        if (lastBackoffAt == Double.NEGATIVE_INFINITY || currentNow - lastBackoffAt >= SIGNAL_DEBOUNCE_MS) {
            lastBackoffAt = currentNow.toDouble()
            throttleCountValue += 1
            lowGainStreak = 0.0
            state = State.RAMP_UP
            baselineBps = null
            pendingCooldownProbe = true
            trial = null
            val decreased = floor(targetThreads * backoffFactor).toInt()
            targetThreads = decreased.coerceIn(minFloor(), maxThreads)
        }
        return targetThreads
    }

    @Synchronized
    fun setMaxThreads(maxThreads: Int): Int {
        val previousMax = this.maxThreads
        this.maxThreads = normalizeMaxThreads(maxThreads)
        if (!enabled) {
            targetThreads = this.maxThreads
            return targetThreads
        }
        if (this.maxThreads != previousMax) {
            trial = null
            state = State.RAMP_UP
            baselineBps = null
            lowGainStreak = 0.0
        }
        targetThreads = targetThreads.coerceIn(minFloor(), this.maxThreads)
        return targetThreads
    }

    private companion object {
        const val MAX_THREADS_LIMIT = 64
        const val STAGGER_BATCH_SIZE = 4
        const val STAGGER_STEP_MS = 25L
        const val INITIAL_RAMP_THRESHOLD = 16
        const val SIGNAL_DEBOUNCE_MS = 1_000.0
        const val MIN_COOLDOWN_MS = 1_000L
        const val MAX_COOLDOWN_MS = 60_000L
        const val MIN_PROBE_THROUGHPUT_BPS = 32.0 * 1024.0
        const val RECHECK_MS = 20_000L
        const val FAILED_RECHECK_MS = 60_000L
    }
}
