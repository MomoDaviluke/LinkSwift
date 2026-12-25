import { describe, expect, it } from 'vitest';
import { AdaptiveConcurrencyController } from '../../src/main/download/adaptive-concurrency';

describe('AdaptiveConcurrencyController', () => {
  function plateau() {
    let now = 0;
    const c = new AdaptiveConcurrencyController({ enabled: true, maxThreads: 48, now: () => now });
    const sample = (ms: number, speed = 2_350_000, flags = {}) => {
      now = ms;
      return c.onSample(speed, { activeWorkers: c.getTargetThreads(), hasPendingWork: true, speedLimited: false, ...flags });
    };
    expect(sample(0, 2_477_166)).toBe(16);
    expect(sample(2000, 2_148_942)).toBe(16);
    expect(sample(4000, 2_345_069)).toBe(16);
    return { c, sample };
  }

  it('rechecks a long 16-stream plateau and keeps growing when the trial pays off', () => {
    const { sample } = plateau();
    for (let t = 6000; t < 24000; t += 2000) expect(sample(t)).toBe(16);
    expect(sample(24000)).toBe(20);
    expect(sample(26000, 2_800_000)).toBe(20);
    expect(sample(28000, 2_900_000)).toBe(24);
  });

  it('rolls back an unproductive trial and waits longer before trying again', () => {
    const { sample } = plateau();
    expect(sample(24000)).toBe(20);
    expect(sample(26000)).toBe(20);
    expect(sample(28000)).toBe(16);
    expect(sample(48000)).toBe(16);
    expect(sample(88000)).toBe(20);
  });

  it('does not promote a trial on a single burst', () => {
    const { sample } = plateau();
    expect(sample(24000)).toBe(20);
    expect(sample(26000, 6_000_000)).toBe(20);
    expect(sample(28000)).toBe(16);
  });

  it.each(['throttle', 'reset_storm'] as const)('discards trial state on %s and honors cooldown', type => {
    const { sample, c } = plateau();
    expect(sample(24000)).toBe(20);
    expect(c.onSignal({ type })).toBe(12);
    expect(sample(36000, 8_000_000)).toBe(12);
    expect(sample(40000, 0, { hasRecentProgress: false })).toBe(12);
    expect(sample(42000)).toBe(16);
  });

  it('also probes when gain stays between the hold and ramp thresholds', () => {
    let now = 0;
    const c = new AdaptiveConcurrencyController({ enabled: true, maxThreads: 48, now: () => now });
    for (; now <= 30000; now += 2000) {
      c.onSample(now ? 1_060_000 : 1_000_000, { activeWorkers: 16, hasPendingWork: true, speedLimited: false });
      if (c.getTargetThreads() > 16) break;
    }
    expect(c.getTargetThreads()).toBe(20);
  });

  it('responds to sustained changes, ignoring isolated spikes and idle or limited samples', () => {
    const { sample } = plateau();
    expect(sample(6000, 6_000_000)).toBe(16);
    expect(sample(8000)).toBe(16);
    expect(sample(10000, 4_000_000)).toBe(16);
    expect(sample(12000, 4_000_000)).toBe(20);
    expect(sample(14000, 4_000_000, { speedLimited: true })).toBe(16);
    expect(sample(90000, 0)).toBe(16);
    expect(sample(92000, 4_000_000, { hasRecentProgress: false })).toBe(16);
    expect(sample(94000, 4_000_000, { hasPendingWork: false })).toBe(16);
  });
  it.each(['throttle', 'reset_storm'] as const)('can reach 9 from a 32 thread cap after %s', type => {
    const controller = new AdaptiveConcurrencyController({ enabled: true, maxThreads: 32 });
    expect(controller.getTargetThreads()).toBe(12);
    expect(controller.onSample(100_000, {
      activeWorkers: 12, hasPendingWork: true, speedLimited: false
    })).toBe(16);
    expect(controller.onSignal({ type })).toBe(9);
    expect(controller.getThrottleCount()).toBe(1);
  });

  it('keeps targetThreads fixed at maxThreads and stagger at 0 when disabled', () => {
    let now = 0;
    const controller = new AdaptiveConcurrencyController({
      enabled: false,
      maxThreads: 24,
      initialThreads: 8,
      now: () => now,
    });

    expect(controller.getTargetThreads()).toBe(24);
    expect(controller.getThrottleCount()).toBe(0);
    expect(controller.getStaggerDelayMs(0)).toBe(0);
    expect(controller.getStaggerDelayMs(4)).toBe(0);
    expect(controller.getStaggerDelayMs(12)).toBe(0);

    now += 3_000;
    expect(
      controller.onSample(50 * 1024 * 1024, {
        activeWorkers: 24,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(24);

    expect(controller.onSignal({ type: 'throttle', retryAfterMs: 25_000 })).toBe(24);
    expect(controller.onSignal({ type: 'reset_storm' })).toBe(24);
    expect(controller.getTargetThreads()).toBe(24);
    expect(controller.getThrottleCount()).toBe(0);

    expect(controller.setMaxThreads(16)).toBe(16);
    expect(controller.getTargetThreads()).toBe(16);
    expect(controller.setMaxThreads(100)).toBe(64);
    expect(controller.setMaxThreads(0)).toBe(1);
  });

  it('starts smoothly at min(maxThreads, 12) with 4-per-batch 25ms stagger delays', () => {
    const controller = new AdaptiveConcurrencyController({
      enabled: true,
      maxThreads: 64,
    });

    expect(controller.getTargetThreads()).toBe(12);
    expect(controller.getStaggerDelayMs(-1)).toBe(0);
    expect(controller.getStaggerDelayMs(0)).toBe(0);
    expect(controller.getStaggerDelayMs(3)).toBe(0);
    expect(controller.getStaggerDelayMs(4)).toBe(25);
    expect(controller.getStaggerDelayMs(7)).toBe(25);
    expect(controller.getStaggerDelayMs(8)).toBe(50);
    expect(controller.getStaggerDelayMs(11)).toBe(50);
    expect(controller.getStaggerDelayMs(12)).toBe(75);

    const capped = new AdaptiveConcurrencyController({
      enabled: true,
      maxThreads: 8,
    });
    expect(capped.getTargetThreads()).toBe(8);
  });

  it('ramps up additively on >=8% gain, locks into steady after two <5% cycles, and respects gating flags', () => {
    let now = 0;
    const controller = new AdaptiveConcurrencyController({
      enabled: true,
      maxThreads: 32,
      now: () => now,
    });

    // Baseline sample at t=0: target < 16 ramps from 12 -> 16
    expect(
      controller.onSample(10_000_000, {
        activeWorkers: 12,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(16);

    // Ignored before sampleIntervalMs (2000ms)
    now = 1_500;
    expect(
      controller.onSample(15_000_000, {
        activeWorkers: 16,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(16);

    // Speed-limited or idle samples must not ramp up or trigger steady lock
    now = 2_000;
    expect(
      controller.onSample(10_000_000, {
        activeWorkers: 16,
        hasPendingWork: true,
        speedLimited: true,
      }),
    ).toBe(16);

    now = 4_000;
    expect(
      controller.onSample(10_000_000, {
        activeWorkers: 16,
        hasPendingWork: false,
        speedLimited: false,
      }),
    ).toBe(16);

    now = 6_000;
    expect(
      controller.onSample(10_000_000, {
        activeWorkers: 0,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(16);

    // >= 8% gain: 10M -> 11M (+10%) ramps 16 -> 20
    now = 8_000;
    expect(
      controller.onSample(11_000_000, {
        activeWorkers: 16,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(20);

    // Modest 6% gain (between 5% and 8%): holds at 20 without incrementing lowGainStreak
    now = 10_000;
    expect(
      controller.onSample(11_660_000, {
        activeWorkers: 20,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(20);

    // First < 5% gain (+2% vs 11M baseline): holds at 20 (streak = 1)
    now = 12_000;
    expect(
      controller.onSample(11_220_000, {
        activeWorkers: 20,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(20);

    // Second consecutive < 5% gain (+3% vs 11M baseline): locks into steady at 20
    now = 14_000;
    expect(
      controller.onSample(11_330_000, {
        activeWorkers: 20,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(20);

    // Remains locked in steady even if throughput later spikes > 8%
    now = 16_000;
    expect(
      controller.onSample(15_000_000, {
        activeWorkers: 20,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(20);
  });

  it('applies multiplicative decrease and Retry-After cooldown (capped at 60s), then resumes probing', () => {
    let now = 0;
    const controller = new AdaptiveConcurrencyController({
      enabled: true,
      maxThreads: 64,
      initialThreads: 24,
      now: () => now,
    });

    // Establish baseline and ramp once: 24 -> 28
    controller.onSample(20_000_000, {
      activeWorkers: 24,
      hasPendingWork: true,
      speedLimited: false,
    });
    now = 2_000;
    expect(
      controller.onSample(24_000_000, {
        activeWorkers: 24,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(28);

    // Throttle with retryAfterMs = 25s -> floor(28 * 0.6) = 16, cooldown = 25s
    now = 5_000;
    expect(controller.onSignal({ type: 'throttle', retryAfterMs: 25_000 })).toBe(16);
    expect(controller.getThrottleCount()).toBe(1);

    // During cooldown (< 30_000), ramp-up is suppressed
    now = 20_000;
    expect(
      controller.onSample(30_000_000, {
        activeWorkers: 16,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(16);

    // After cooldown (>= 30_000), probing ramp-up resumes: 16 -> 20
    now = 30_000;
    expect(
      controller.onSample(22_000_000, {
        activeWorkers: 16,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(20);

    // Huge retryAfterMs is capped at 60_000ms
    now = 35_000;
    expect(controller.onSignal({ type: 'throttle', retryAfterMs: 180_000 })).toBe(12);
    expect(controller.getThrottleCount()).toBe(2);

    now = 94_000;
    expect(
      controller.onSample(25_000_000, {
        activeWorkers: 12,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(12);

    now = 96_000;
    expect(
      controller.onSample(25_000_000, {
        activeWorkers: 12,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(16);
  });

  it('handles reset_storm, burst signal debouncing, and maxThreads=1 floor edge cases', () => {
    let now = 1_000;
    const controller = new AdaptiveConcurrencyController({
      enabled: true,
      maxThreads: 64,
      initialThreads: 20,
      now: () => now,
    });

    // Multiple signals in < 1000ms burst only back off once, while extending cooldown if larger retryAfterMs arrives
    expect(controller.onSignal({ type: 'reset_storm' })).toBe(12); // floor(20 * 0.6) = 12
    expect(controller.getThrottleCount()).toBe(1);

    now = 1_200;
    expect(controller.onSignal({ type: 'throttle', retryAfterMs: 25_000 })).toBe(12);
    expect(controller.getThrottleCount()).toBe(1);

    // Still inside extended 25s cooldown (1200 + 25000 = 26200)
    now = 20_000;
    expect(
      controller.onSample(20_000_000, {
        activeWorkers: 12,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(12);

    // Outside burst debounce window, repeated signals step down to floor=2
    now = 22_000;
    expect(controller.onSignal({ type: 'reset_storm' })).toBe(7); // floor(12 * 0.6) = 7
    now = 24_000;
    expect(controller.onSignal({ type: 'reset_storm' })).toBe(4);
    now = 26_000;
    expect(controller.onSignal({ type: 'reset_storm' })).toBe(2);
    now = 28_000;
    expect(controller.onSignal({ type: 'reset_storm' })).toBe(2);
    expect(controller.getThrottleCount()).toBe(5);

    // setMaxThreads clamps target down to new upper bound and supports maxThreads = 1
    expect(controller.setMaxThreads(1)).toBe(1);
    expect(controller.getTargetThreads()).toBe(1);
    now = 30_000;
    expect(controller.onSignal({ type: 'throttle' })).toBe(1);
    now = 50_000;
    expect(
      controller.onSample(10_000_000, {
        activeWorkers: 1,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(1);
  });

  it('resets baselineBps on setMaxThreads so raising maxThreads after lowering can ramp up again', () => {
    let now = 0;
    const controller = new AdaptiveConcurrencyController({
      enabled: true,
      maxThreads: 32,
      initialThreads: 20,
      now: () => now,
    });

    // Establish a high baseline at 20 threads and lock into steady
    controller.onSample(50_000_000, {
      activeWorkers: 20,
      hasPendingWork: true,
      speedLimited: false,
    });
    now = 2_000;
    controller.onSample(50_500_000, {
      activeWorkers: 20,
      hasPendingWork: true,
      speedLimited: false,
    });
    now = 4_000;
    controller.onSample(50_500_000, {
      activeWorkers: 20,
      hasPendingWork: true,
      speedLimited: false,
    });
    expect(controller.getTargetThreads()).toBe(20);

    // Lower cap 32 -> 8 (clamps targetThreads to 8), then raise back 8 -> 32
    expect(controller.setMaxThreads(8)).toBe(8);
    expect(controller.setMaxThreads(32)).toBe(8);

    // Now sample at lower throughput (8 threads cannot match old 20-thread 50 MB/s baseline).
    // Because baselineBps was reset, increasing throughput from 15M -> 20M ramps above 8!
    now = 6_000;
    expect(
      controller.onSample(15_000_000, {
        activeWorkers: 8,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(12);

    now = 8_000;
    expect(
      controller.onSample(20_000_000, {
        activeWorkers: 12,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(16);

    now = 10_000;
    expect(
      controller.onSample(24_000_000, {
        activeWorkers: 16,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(20);
  });

  it('does not ramp on initial 0 B/s startup sample and ramps normally once throughput arrives', () => {
    let now = 0;
    const controller = new AdaptiveConcurrencyController({
      enabled: true,
      maxThreads: 32,
      now: () => now,
    });

    expect(controller.getTargetThreads()).toBe(12);

    // 0 B/s sample before first byte arrives must keep targetThreads at 12
    expect(
      controller.onSample(0, {
        activeWorkers: 12,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(12);

    // Once real throughput arrives, initial ramp 12 -> 16 proceeds normally
    now = 2_000;
    expect(
      controller.onSample(8_000_000, {
        activeWorkers: 12,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(16);

    // Subsequent >= 8% gain ramps 16 -> 20
    now = 4_000;
    expect(
      controller.onSample(10_000_000, {
        activeWorkers: 16,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(20);
  });

  it('does not ramp up after reset_storm cooldown when hasRecentProgress is false even with positive EMA throughput', () => {
    let now = 0;
    const controller = new AdaptiveConcurrencyController({
      enabled: true,
      maxThreads: 32,
      initialThreads: 12,
      cooldownMs: 15_000,
      now: () => now,
    });

    // Establish initial target: 12 -> 16
    expect(
      controller.onSample(500_000, {
        activeWorkers: 12,
        hasPendingWork: true,
        speedLimited: false,
        hasRecentProgress: true,
      }),
    ).toBe(16);

    // reset_storm drops 16 -> 9 and sets 15s cooldown
    now = 2_000;
    expect(controller.onSignal({ type: 'reset_storm' })).toBe(9);
    expect(controller.getThrottleCount()).toBe(1);

    // After cooldown expires, stalled download with stale positive throughput must NOT ramp up
    now = 18_000;
    expect(
      controller.onSample(1_049, {
        activeWorkers: 9,
        hasPendingWork: true,
        speedLimited: false,
        hasRecentProgress: false,
      }),
    ).toBe(9);

    // Even a larger stale EMA tail must not ramp up or consume pendingCooldownProbe while stalled
    now = 20_000;
    expect(
      controller.onSample(500_000, {
        activeWorkers: 9,
        hasPendingWork: true,
        speedLimited: false,
        hasRecentProgress: false,
      }),
    ).toBe(9);

    // Once real progress resumes with healthy throughput, pendingCooldownProbe ramps 9 -> 13
    now = 22_000;
    expect(
      controller.onSample(200_000, {
        activeWorkers: 9,
        hasPendingWork: true,
        speedLimited: false,
        hasRecentProgress: true,
      }),
    ).toBe(13);

    // Subsequent >= 8% gain continues ramping 13 -> 17
    now = 24_000;
    expect(
      controller.onSample(250_000, {
        activeWorkers: 13,
        hasPendingWork: true,
        speedLimited: false,
        hasRecentProgress: true,
      }),
    ).toBe(17);
  });

  it('does not blindly jump targetThreads after reset_storm cooldown on negligible throughput', () => {
    let now = 0;
    const controller = new AdaptiveConcurrencyController({
      enabled: true,
      maxThreads: 32,
      initialThreads: 12,
      cooldownMs: 15_000,
      now: () => now,
    });

    expect(
      controller.onSample(500_000, {
        activeWorkers: 12,
        hasPendingWork: true,
        speedLimited: false,
      }),
    ).toBe(16);

    now = 2_000;
    expect(controller.onSignal({ type: 'reset_storm' })).toBe(9);

    // Negligible throughput (< 32 KiB/s) records baseline without jumping +stepUp
    now = 18_000;
    expect(
      controller.onSample(1_049, {
        activeWorkers: 9,
        hasPendingWork: true,
        speedLimited: false,
        hasRecentProgress: true,
      }),
    ).toBe(9);

    // Flat negligible throughput stays at 9
    now = 20_000;
    expect(
      controller.onSample(1_049, {
        activeWorkers: 9,
        hasPendingWork: true,
        speedLimited: false,
        hasRecentProgress: true,
      }),
    ).toBe(9);

    // When throughput later jumps meaningfully above baseline, normal gain rule ramps 9 -> 13
    now = 22_000;
    expect(
      controller.onSample(100_000, {
        activeWorkers: 9,
        hasPendingWork: true,
        speedLimited: false,
        hasRecentProgress: true,
      }),
    ).toBe(13);
  });
});
