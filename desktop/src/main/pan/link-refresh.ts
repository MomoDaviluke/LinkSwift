import type { IDownloadEngine } from '../download/engine-interface';
import type {
  DownloadTaskSnapshot,
  DownloadTelemetryPayload,
  PanId
} from '../../shared/types';

/** A fresh direct link produced by a netdisk-specific provider. */
export interface RefreshedLink {
  url: string;
  headers?: Record<string, string>;
  mirrorUrls?: string[];
  /** When true, replace task headers cleanly instead of merging previous headers (prevents Cookie leaks across CDNs). */
  replaceHeaders?: boolean;
}

/** Small provider seam so more netdisks can be added without changing refresh accounting. */
export interface LinkRefreshProvider {
  readonly panId: PanId;
  canRefresh(task: DownloadTaskSnapshot): boolean;
  refresh(task: DownloadTaskSnapshot): Promise<RefreshedLink>;
}

export interface LinkRefreshEvent {
  taskId: string;
  panId: PanId;
  attempt: number;
  outcome: 'attempt' | 'refreshed' | 'exhausted' | 'aborted';
  errorCode?: string;
}

export interface LinkRefreshCoordinatorOptions {
  engine: Pick<IDownloadEngine, 'updateUrlAndResume'>;
  providers: readonly LinkRefreshProvider[];
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onEvent?: (event: LinkRefreshEvent) => void;
}

interface RefreshState {
  taskId: string;
  panId: PanId;
  provider: LinkRefreshProvider;
  lastTask: DownloadTaskSnapshot;
  /** Number of resolver calls made without any real byte progress. */
  attempts: number;
  exhausted: boolean;
  baselineBytes: number;
  inFlight: boolean;
  waiting: boolean;
  updating: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  pendingExpiredTask: DownloadTaskSnapshot | null;
  /** Last controlEpoch observed from the worker; a larger value means the user acted. */
  controlEpoch: number;
  /** Internal only; never persisted. Bumped to invalidate timers and in-flight work. */
  generation: number;
  lastErrorCode?: string;
}

interface RefreshFailure {
  code: string;
  retryable: boolean;
}

const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,39}$/;
const TERMINAL_STATUSES = new Set(['completed', 'canceled', 'error']);
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const MAX_REFRESHED_MIRRORS = 16;

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

function nonNegativeNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function describeFailure(error: unknown): RefreshFailure {
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; retryable?: unknown };
    if (typeof record.code === 'string' && ERROR_CODE_PATTERN.test(record.code)) {
      return { code: record.code, retryable: record.retryable !== false };
    }
  }
  return { code: 'UPSTREAM', retryable: true };
}

/**
 * Merge refreshed headers over the task's previous headers, overriding case-insensitively.
 * The inputs are never mutated.
 */
export function mergeRefreshedHeaders(
  existing: Record<string, string> | undefined,
  refreshed: Record<string, string> | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(existing ?? {})) {
    if (typeof value === 'string') out[key] = value;
  }
  for (const [key, value] of Object.entries(refreshed ?? {})) {
    if (typeof value !== 'string') continue;
    for (const oldKey of Object.keys(out)) {
      if (oldKey.toLowerCase() === key.toLowerCase()) delete out[oldKey];
    }
    out[key] = value;
  }
  return out;
}

function normalizeRefreshedLink(raw: RefreshedLink | undefined): RefreshedLink {
  if (!raw || typeof raw.url !== 'string' || CONTROL_CHARS_RE.test(raw.url)) {
    throw Object.assign(new Error('Invalid refreshed link'), { code: 'INVALID_LINK', retryable: false });
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.url);
  } catch {
    throw Object.assign(new Error('Invalid refreshed link'), { code: 'INVALID_LINK', retryable: false });
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    throw Object.assign(new Error('Invalid refreshed link'), { code: 'INVALID_LINK', retryable: false });
  }
  const mirrorUrls: string[] = [];
  if (Array.isArray(raw.mirrorUrls)) {
    for (const candidate of raw.mirrorUrls) {
      if (mirrorUrls.length >= MAX_REFRESHED_MIRRORS) break;
      if (typeof candidate !== 'string' || CONTROL_CHARS_RE.test(candidate)) continue;
      try {
        const m = new URL(candidate);
        if (
          (m.protocol === 'http:' || m.protocol === 'https:') &&
          !m.username &&
          !m.password &&
          candidate !== raw.url &&
          !mirrorUrls.includes(candidate)
        ) {
          mirrorUrls.push(candidate);
        }
      } catch {
        // Drop invalid mirror URLs silently.
      }
    }
  }
  return {
    url: raw.url,
    headers: raw.headers,
    ...(mirrorUrls.length > 0 ? { mirrorUrls } : {}),
    ...(raw.replaceHeaders === true ? { replaceHeaders: true } : {})
  };
}

/**
 * Watches expired download tasks and asks a provider for a fresh direct link.
 *
 * Automatic calls are budgeted per task while there is no real byte progress. Telemetry caused
 * by our own updateUrlAndResume (queued/probing) must never refill that budget; otherwise a
 * successful refresh that immediately expires again would loop forever.
 */
export class LinkRefreshCoordinator {
  private readonly engine: Pick<IDownloadEngine, 'updateUrlAndResume'>;
  private readonly providers: readonly LinkRefreshProvider[];
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly onEvent?: (event: LinkRefreshEvent) => void;
  private readonly states = new Map<string, RefreshState>();
  private stopped = false;

  constructor(options: LinkRefreshCoordinatorOptions) {
    this.engine = options.engine;
    this.providers = options.providers;
    this.maxAttempts = positiveInteger(options.maxAttempts, 3);
    this.baseDelayMs = nonNegativeNumber(options.baseDelayMs, 2000);
    this.maxDelayMs = nonNegativeNumber(options.maxDelayMs, 10000);
    this.onEvent = options.onEvent;
  }

  handleTelemetry(payload: DownloadTelemetryPayload): void {
    if (this.stopped) return;
    const seen = new Set<string>();
    for (const task of payload.tasks) {
      seen.add(task.id);
      this.handleTask(task);
    }
    if (!payload.activeOnly) {
      for (const state of [...this.states.values()]) {
        if (!seen.has(state.taskId)) {
          this.abortMissing(state);
        }
      }
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const state of this.states.values()) {
      this.disposeState(state);
    }
    this.states.clear();
  }

  private handleTask(task: DownloadTaskSnapshot): void {
    const existing = this.states.get(task.id);
    const provider = this.findProvider(task);

    if (task.status === 'expired') {
      if (!provider) {
        if (existing) this.disposeState(existing);
        return;
      }
      if (existing && existing.provider !== provider) {
        this.disposeState(existing);
        this.states.delete(task.id);
      }
      const state = this.states.get(task.id) ?? this.createState(task, provider);
      this.noteExternalControl(state, task);
      this.handleExpired(state, task);
      return;
    }

    if (!existing) return;
    if (!provider || existing.provider !== provider) {
      this.disposeState(existing);
      this.states.delete(existing.taskId);
      return;
    }
    this.handleActive(task, existing);
  }

  private findProvider(task: DownloadTaskSnapshot): LinkRefreshProvider | undefined {
    for (const provider of this.providers) {
      if (provider.panId !== task.panId) continue;
      try {
        if (provider.canRefresh(task)) return provider;
      } catch {
        // A broken provider predicate must never break telemetry handling.
      }
    }
    return undefined;
  }

  private createState(task: DownloadTaskSnapshot, provider: LinkRefreshProvider): RefreshState {
    const state: RefreshState = {
      taskId: task.id,
      panId: task.panId ?? provider.panId,
      provider,
      lastTask: task,
      attempts: 0,
      exhausted: false,
      baselineBytes: task.downloadedBytes || 0,
      inFlight: false,
      waiting: false,
      updating: false,
      timer: null,
      pendingExpiredTask: null,
      controlEpoch: task.controlEpoch ?? 0,
      generation: 0
    };
    this.states.set(task.id, state);
    return state;
  }

  private handleExpired(state: RefreshState, task: DownloadTaskSnapshot): void {
    state.lastTask = task;
    const bytes = task.downloadedBytes || 0;

    if (bytes > state.baselineBytes) {
      // Real data arrived since the last expiry: the previous link worked, so refill the budget.
      this.recordProgress(state, bytes);
    }

    if (state.updating) {
      // Very fast re-expiry while the update RPC is pending. Keep the latest snapshot; the RPC
      // callback consumes it in the same generation/budget after the RPC settles.
      state.pendingExpiredTask = task;
      return;
    }
    if (state.waiting || state.inFlight || state.exhausted) return;
    if (state.attempts >= this.maxAttempts) {
      this.markExhausted(state, state.lastErrorCode ?? 'RETRY_EXHAUSTED');
      return;
    }
    this.startAttempt(state, task);
  }

  private handleActive(task: DownloadTaskSnapshot, state: RefreshState): void {
    if (TERMINAL_STATUSES.has(task.status)) {
      this.disposeState(state);
      this.states.delete(state.taskId);
      return;
    }
    this.noteExternalControl(state, task);
    if (state.updating) {
      // queued/probing/downloading caused by our own updateUrlAndResume is not progress, but it is
      // evidence that the worker accepted the update. Keep the latest snapshot so a lost RPC
      // receipt (timeout/reject) does not schedule a duplicate refresh against a live task.
      // Any older expired snapshot remembered while the RPC was pending is superseded by this
      // newer active observation; consuming it after the RPC settles would refresh a live task.
      state.pendingExpiredTask = null;
      state.lastTask = task;
      const bytes = task.downloadedBytes || 0;
      if (bytes > state.baselineBytes) {
        this.recordProgress(state, bytes);
      }
      return;
    }

    if (state.waiting || state.inFlight) {
      // An active snapshot while a timer/resolver is pending supersedes that work, but must not
      // refill the budget. This also reconciles an RPC that timed out after the worker committed.
      this.invalidatePendingWork(state);
    }

    const bytes = task.downloadedBytes || 0;
    if (bytes > state.baselineBytes) {
      this.recordProgress(state, bytes);
    }
    state.lastTask = task;
  }

  /**
   * Explicit user controls (retry/resume/pause) bump task.controlEpoch in the worker. They
   * invalidate pending automation so an old RPC cannot overwrite the new choice, but they do
   * NOT refill the automatic-refresh budget. Only measured byte progress does that.
   */
  private noteExternalControl(state: RefreshState, task: DownloadTaskSnapshot): void {
    const epoch = task.controlEpoch ?? 0;
    if (epoch <= state.controlEpoch) return;
    state.controlEpoch = epoch;
    this.invalidatePendingWork(state);
    state.lastTask = task;
    const bytes = task.downloadedBytes || 0;
    if (bytes > state.baselineBytes) {
      this.recordProgress(state, bytes);
    }
  }

  private invalidatePendingWork(state: RefreshState): void {
    this.cancelTimer(state);
    state.waiting = false;
    state.inFlight = false;
    state.updating = false;
    state.pendingExpiredTask = null;
    state.generation += 1;
  }

  private recordProgress(state: RefreshState, bytes: number): void {
    state.attempts = 0;
    state.exhausted = false;
    state.lastErrorCode = undefined;
    state.baselineBytes = bytes;
  }

  private startAttempt(state: RefreshState, task: DownloadTaskSnapshot): void {
    if (this.stopped) return;
    state.lastTask = task;
    state.attempts += 1;
    const attempt = state.attempts;
    const generation = state.generation;
    state.inFlight = true;
    this.emit({ taskId: state.taskId, panId: state.panId, attempt, outcome: 'attempt' });

    let pending: Promise<RefreshedLink>;
    try {
      pending = Promise.resolve(state.provider.refresh(task));
    } catch (error) {
      pending = Promise.reject(error);
    }

    pending.then(
      (refreshed) => {
        if (!this.isCurrent(state, generation) || !state.inFlight || state.attempts !== attempt) return;
        state.inFlight = false;
        let link: RefreshedLink;
        try {
          link = normalizeRefreshedLink(refreshed);
        } catch (error) {
          this.failAttempt(state, task, attempt, error);
          return;
        }
        this.runUpdate(state, task, generation, attempt, link);
      },
      (error) => {
        if (!this.isCurrent(state, generation) || !state.inFlight || state.attempts !== attempt) return;
        state.inFlight = false;
        this.failAttempt(state, task, attempt, error);
      }
    );
  }

  private runUpdate(
    state: RefreshState,
    task: DownloadTaskSnapshot,
    generation: number,
    attempt: number,
    link: RefreshedLink
  ): void {
    state.updating = true;
    state.pendingExpiredTask = null;
    const headers = link.replaceHeaders
      ? mergeRefreshedHeaders(undefined, link.headers)
      : mergeRefreshedHeaders(task.headers, link.headers);

    const hadMirrors = Array.isArray(task.mirrorUrls) && task.mirrorUrls.length > 0;
    const hasNewMirrors = Array.isArray(link.mirrorUrls) && link.mirrorUrls.length > 0;

    let pending: Promise<DownloadTaskSnapshot | null>;
    try {
      pending = Promise.resolve(
        this.engine.updateUrlAndResume({
          id: task.id,
          url: link.url,
          ...(hasNewMirrors
            ? { mirrorUrls: link.mirrorUrls }
            : hadMirrors
              ? { mirrorUrls: [] }
              : {}),
          headers,
          expectedStatus: 'expired'
        })
      );
    } catch (error) {
      pending = Promise.reject(error);
    }

    pending.then(
      (updated) => {
        if (!this.isCurrent(state, generation)) return;
        state.updating = false;
        if (updated === null) {
          this.abortState(state, 'UPDATE_REJECTED');
          return;
        }
        this.emit({ taskId: state.taskId, panId: state.panId, attempt, outcome: 'refreshed' });
        const pendingExpired = state.pendingExpiredTask;
        state.pendingExpiredTask = null;
        if (pendingExpired && this.isCurrent(state, generation)) {
          this.handleExpired(state, pendingExpired);
        }
      },
      (error) => {
        if (!this.isCurrent(state, generation)) return;
        state.updating = false;
        const pending = state.pendingExpiredTask;
        state.pendingExpiredTask = null;
        // The worker may have committed the update before the proxy saw a timeout/disconnect.
        // Reconcile the early snapshot: real bytes refill the budget, mere activity never does.
        if (pending) {
          state.lastTask = pending;
          const bytes = pending.downloadedBytes || 0;
          if (bytes > state.baselineBytes) {
            this.recordProgress(state, bytes);
          }
        }
        // A receipt timeout/disconnect is not proof that the worker rejected the update. If the
        // latest snapshot is already active (queued/probing/downloading/merging), treat the update
        // as committed: do not retry, abort, or refill the budget; let later telemetry drive us.
        if (state.lastTask.status !== 'expired') return;
        this.failAttempt(state, task, attempt, error);
      }
    );
  }

  private failAttempt(
    state: RefreshState,
    task: DownloadTaskSnapshot,
    attempt: number,
    error: unknown
  ): void {
    const failure = describeFailure(error);
    state.lastErrorCode = failure.code;
    state.pendingExpiredTask = null;

    if (!failure.retryable || state.attempts >= this.maxAttempts) {
      this.markExhausted(state, failure.code);
      return;
    }

    const delay =
      attempt >= 1
        ? Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** Math.max(0, state.attempts - 1))
        : 0;
    const generation = state.generation;
    state.waiting = true;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (!this.isCurrent(state, generation) || !state.waiting) return;
      state.waiting = false;
      // A queued/probing snapshot may have arrived without cancelling this timer (for example an
      // activeOnly sample or a snapshot saved while an earlier RPC was pending). Never refresh on
      // top of a task that is no longer expired.
      if (state.exhausted || state.lastTask.status !== 'expired') return;
      this.handleExpired(state, state.lastTask);
    }, delay);
  }

  private markExhausted(state: RefreshState, code: string): void {
    if (state.exhausted) return;
    this.cancelTimer(state);
    state.waiting = false;
    state.pendingExpiredTask = null;
    state.exhausted = true;
    state.lastErrorCode = code;
    this.emit({
      taskId: state.taskId,
      panId: state.panId,
      attempt: state.attempts,
      outcome: 'exhausted',
      errorCode: code
    });
  }

  private abortMissing(state: RefreshState): void {
    const shouldNotify = !state.exhausted;
    const attempt = state.attempts;
    const taskId = state.taskId;
    const panId = state.panId;
    this.disposeState(state);
    this.states.delete(taskId);
    if (shouldNotify) {
      this.emit({ taskId, panId, attempt, outcome: 'aborted', errorCode: 'TASK_REMOVED' });
    }
  }

  private abortState(state: RefreshState, code: string): void {
    const taskId = state.taskId;
    const panId = state.panId;
    const attempt = state.attempts;
    this.disposeState(state);
    this.states.delete(taskId);
    this.emit({ taskId, panId, attempt, outcome: 'aborted', errorCode: code });
  }

  private isCurrent(state: RefreshState, generation: number): boolean {
    return !this.stopped && this.states.get(state.taskId) === state && state.generation === generation;
  }

  private cancelTimer(state: RefreshState): void {
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  private disposeState(state: RefreshState): void {
    this.cancelTimer(state);
    state.waiting = false;
    state.inFlight = false;
    state.updating = false;
    state.pendingExpiredTask = null;
    state.generation += 1;
  }

  private emit(event: LinkRefreshEvent): void {
    if (this.stopped) return;
    try {
      this.onEvent?.(event);
    } catch {
      // UI listeners must never destabilize refresh accounting.
    }
  }
}
