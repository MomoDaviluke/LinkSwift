export type ConcurrencyEvent =
  | { type: 'throttle'; retryAfterMs?: number } // 429 / 503 / concurrent 403
  | { type: 'reset_storm' }; // short-window multi-stream ECONNRESET/ETIMEDOUT

export interface AdaptiveConcurrencyOptions {
  enabled: boolean;
  maxThreads: number;
  initialThreads?: number; // default: enabled ? Math.min(maxThreads, 12) : maxThreads
  stepUp?: number; // default: 4
  sampleIntervalMs?: number; // default: 2_000
  minGainRatio?: number; // default: 0.08
  holdGainRatio?: number; // default: 0.05
  backoffFactor?: number; // default: 0.6
  cooldownMs?: number; // default: 15_000
  now?: () => number;
}

export interface AdaptiveSampleContext {
  activeWorkers: number;
  hasPendingWork: boolean;
  speedLimited: boolean;
  hasRecentProgress?: boolean;
}

type ControllerState = 'ramp_up' | 'steady';

const MAX_THREADS_LIMIT = 64;
const STAGGER_BATCH_SIZE = 4;
const STAGGER_STEP_MS = 25;
const INITIAL_RAMP_THRESHOLD = 16;
const SIGNAL_DEBOUNCE_MS = 1_000;
const MIN_COOLDOWN_MS = 1_000;
const MAX_COOLDOWN_MS = 60_000;
const MIN_PROBE_THROUGHPUT_BPS = 32 * 1024;
const RECHECK_MS = 20_000;
const FAILED_RECHECK_MS = 60_000;

function normalizeMaxThreads(maxThreads: number): number {
  if (!Number.isFinite(maxThreads)) {
    return 1;
  }
  return Math.max(1, Math.min(MAX_THREADS_LIMIT, Math.floor(maxThreads)));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export class AdaptiveConcurrencyController {
  private readonly enabled: boolean;
  private maxThreads: number;
  private targetThreads: number;
  private readonly stepUp: number;
  private readonly sampleIntervalMs: number;
  private readonly minGainRatio: number;
  private readonly holdGainRatio: number;
  private readonly backoffFactor: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  private state: ControllerState = 'ramp_up';
  private throttleCount = 0;
  private lowGainStreak = 0;
  private baselineBps: number | null = null;
  private lastSampleAt = -Infinity;
  private cooldownUntil = -Infinity;
  private lastBackoffAt = -Infinity;
  private pendingCooldownProbe = false;
  private nextProbeAt = Infinity;
  private changeDirection = 0;
  private trial: { previous: number; firstBps?: number } | null = null;

  constructor(options: AdaptiveConcurrencyOptions) {
    this.enabled = Boolean(options.enabled);
    this.maxThreads = normalizeMaxThreads(options.maxThreads);
    this.stepUp =
      options.stepUp !== undefined && Number.isFinite(options.stepUp)
        ? Math.max(1, Math.floor(options.stepUp))
        : 4;
    this.sampleIntervalMs =
      options.sampleIntervalMs !== undefined && Number.isFinite(options.sampleIntervalMs)
        ? Math.max(0, options.sampleIntervalMs)
        : 2_000;
    this.minGainRatio = options.minGainRatio ?? 0.08;
    this.holdGainRatio = options.holdGainRatio ?? 0.05;
    this.backoffFactor =
      options.backoffFactor !== undefined && Number.isFinite(options.backoffFactor)
        ? clamp(options.backoffFactor, 0.1, 0.99)
        : 0.6;
    this.cooldownMs =
      options.cooldownMs !== undefined && Number.isFinite(options.cooldownMs)
        ? Math.max(0, options.cooldownMs)
        : 15_000;
    this.now = options.now ?? (() => Date.now());

    if (!this.enabled) {
      this.targetThreads = this.maxThreads;
    } else {
      const defaultInitial = Math.min(this.maxThreads, 12);
      const rawInitial =
        options.initialThreads !== undefined && Number.isFinite(options.initialThreads)
          ? Math.floor(options.initialThreads)
          : defaultInitial;
      this.targetThreads = clamp(rawInitial, this.getMinFloor(), this.maxThreads);
    }
  }

  private getMinFloor(): number {
    return Math.min(this.maxThreads, 2);
  }

  getTargetThreads(): number {
    return this.targetThreads;
  }

  getThrottleCount(): number {
    return this.throttleCount;
  }

  getStaggerDelayMs(workerIndex: number): number {
    if (!this.enabled) {
      return 0;
    }
    const index = Number.isFinite(workerIndex) ? Math.max(0, Math.floor(workerIndex)) : 0;
    return Math.floor(index / STAGGER_BATCH_SIZE) * STAGGER_STEP_MS;
  }

  private hold(now: number, speed: number, delay = RECHECK_MS): void {
    this.state = 'steady';
    this.baselineBps = speed;
    this.lowGainStreak = 0;
    this.changeDirection = 0;
    this.nextProbeAt = now + delay;
    this.trial = null;
  }

  onSample(totalBytesPerSec: number, context: AdaptiveSampleContext): number {
    if (!this.enabled) {
      return this.targetThreads;
    }

    const currentNow = this.now();
    if (this.lastSampleAt !== -Infinity && currentNow - this.lastSampleAt < this.sampleIntervalMs) {
      return this.targetThreads;
    }

    if (currentNow < this.cooldownUntil) {
      return this.targetThreads;
    }

    const throughput = Number.isFinite(totalBytesPerSec) ? Math.max(0, totalBytesPerSec) : 0;
    if (
      context.speedLimited ||
      !context.hasPendingWork ||
      context.activeWorkers <= 0 ||
      context.hasRecentProgress === false
    ) {
      this.lastSampleAt = currentNow;
      this.changeDirection = 0;
      if (this.trial) {
        this.targetThreads = this.trial.previous;
        this.hold(currentNow, this.baselineBps ?? throughput, FAILED_RECHECK_MS);
      }
      return this.targetThreads;
    }

    this.lastSampleAt = currentNow;

    if (this.state === 'steady' && this.baselineBps !== null) {
      if (this.trial) {
        // Compare two samples against the speed just before adding workers.
        if (this.trial.firstBps === undefined) {
          this.trial.firstBps = throughput;
          return this.targetThreads;
        }
        const sustained = Math.min(this.trial.firstBps, throughput);
        if (sustained < this.baselineBps * (1 + this.minGainRatio)) {
          this.targetThreads = this.trial.previous;
          this.hold(currentNow, this.baselineBps, FAILED_RECHECK_MS);
          return this.targetThreads;
        }
        this.baselineBps = (this.trial.firstBps + throughput) / 2;
        this.trial = null;
        this.state = 'ramp_up';
        this.targetThreads = Math.min(this.maxThreads, this.targetThreads + this.stepUp);
        return this.targetThreads;
      }
      if (throughput < MIN_PROBE_THROUGHPUT_BPS || this.targetThreads >= this.maxThreads ||
          context.activeWorkers !== this.targetThreads) {
        this.changeDirection = 0;
        return this.targetThreads;
      }
      const delta = throughput - this.baselineBps;
      const direction = Math.abs(delta) >= this.baselineBps * 0.25 ? Math.sign(delta) : 0;
      const changed = direction !== 0 && direction === this.changeDirection;
      this.changeDirection = direction;
      if (currentNow >= this.nextProbeAt || changed) {
        this.trial = { previous: this.targetThreads };
        this.baselineBps = throughput;
        this.targetThreads = Math.min(this.maxThreads, this.targetThreads + this.stepUp);
      }
      return this.targetThreads;
    }

    if (this.baselineBps === null) {
      if (throughput <= 0) {
        return this.targetThreads;
      }
      this.baselineBps = throughput;
      if (this.pendingCooldownProbe) {
        this.pendingCooldownProbe = false;
        if (
          throughput >= MIN_PROBE_THROUGHPUT_BPS &&
          this.targetThreads < this.maxThreads
        ) {
          this.targetThreads = Math.min(this.maxThreads, this.targetThreads + this.stepUp);
        }
      } else if (
        this.targetThreads < INITIAL_RAMP_THRESHOLD &&
        this.targetThreads < this.maxThreads
      ) {
        this.targetThreads = Math.min(this.maxThreads, this.targetThreads + this.stepUp);
      }
      return this.targetThreads;
    }

    const gainRatio =
      this.baselineBps > 0
        ? (throughput - this.baselineBps) / this.baselineBps
        : throughput > 0
          ? 1
          : 0;

    if (
      gainRatio >= this.minGainRatio ||
      (this.targetThreads < INITIAL_RAMP_THRESHOLD && this.throttleCount === 0 && throughput > 0)
    ) {
      this.lowGainStreak = 0;
      this.baselineBps = Math.max(this.baselineBps, throughput);
      this.targetThreads = Math.min(this.maxThreads, this.targetThreads + this.stepUp);
    } else {
      // Give marginal gains four samples to settle instead of waiting forever.
      this.lowGainStreak += gainRatio < this.holdGainRatio ? 1 : 0.5;
      if (this.lowGainStreak >= 2) {
        this.hold(currentNow, throughput);
      }
    }

    return this.targetThreads;
  }

  onSignal(event: ConcurrencyEvent): number {
    if (!this.enabled) {
      return this.targetThreads;
    }

    const currentNow = this.now();
    const rawCooldown =
      event.type === 'throttle' &&
      event.retryAfterMs !== undefined &&
      Number.isFinite(event.retryAfterMs)
        ? Math.max(this.cooldownMs, event.retryAfterMs)
        : this.cooldownMs;
    const effectiveCooldown = clamp(rawCooldown, MIN_COOLDOWN_MS, MAX_COOLDOWN_MS);

    this.cooldownUntil = Math.max(this.cooldownUntil, currentNow + effectiveCooldown);

    if (this.lastBackoffAt === -Infinity || currentNow - this.lastBackoffAt >= SIGNAL_DEBOUNCE_MS) {
      this.lastBackoffAt = currentNow;
      this.throttleCount += 1;
      this.lowGainStreak = 0;
      this.state = 'ramp_up';
      this.baselineBps = null;
      this.pendingCooldownProbe = true;
      this.trial = null;

      const decreased = Math.floor(this.targetThreads * this.backoffFactor);
      this.targetThreads = clamp(decreased, this.getMinFloor(), this.maxThreads);
    }

    return this.targetThreads;
  }

  setMaxThreads(maxThreads: number): number {
    const previousMax = this.maxThreads;
    this.maxThreads = normalizeMaxThreads(maxThreads);

    if (!this.enabled) {
      this.targetThreads = this.maxThreads;
      return this.targetThreads;
    }

    if (this.maxThreads !== previousMax) {
      this.trial = null;
      this.state = 'ramp_up';
      this.baselineBps = null;
      this.lowGainStreak = 0;
    }

    this.targetThreads = clamp(this.targetThreads, this.getMinFloor(), this.maxThreads);
    return this.targetThreads;
  }
}
