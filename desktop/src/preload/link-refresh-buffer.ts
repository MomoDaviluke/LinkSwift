import type { LinkRefreshEvent } from '../main/pan/link-refresh';
import type { Unsubscribe } from '../shared/types';

function isTerminal(event: Pick<LinkRefreshEvent, 'outcome'>): boolean {
  return event.outcome === 'exhausted' || event.outcome === 'aborted';
}

/**
 * Preload-side replay buffer for link refresh events. The bridge receives these from the main
 * process as soon as it loads, while a page task only knows its taskId after enqueue resolves.
 * Buffer early events per task and synchronously replay them on subscribe so a terminal result is
 * never lost to message ordering.
 */
export class LinkRefreshEventBuffer {
  private readonly pending = new Map<string, LinkRefreshEvent[]>();
  private readonly subscribers = new Map<string, Set<(event: LinkRefreshEvent) => void>>();
  private readonly maxPerTask: number;
  private readonly maxTotal: number;
  private total = 0;
  private nonTerminalTotal = 0;

  constructor(options: { maxPerTask?: number; maxTotal?: number } = {}) {
    this.maxPerTask = Math.max(1, Math.floor(options.maxPerTask ?? 32));
    this.maxTotal = Math.max(1, Math.floor(options.maxTotal ?? 256));
  }

  accept(event: LinkRefreshEvent): void {
    const subscribers = this.subscribers.get(event.taskId);
    if (subscribers && subscribers.size > 0) {
      const snapshot = [...subscribers];
      for (const cb of snapshot) {
        try {
          cb(event);
        } catch {
          // A broken page callback must not break IPC dispatch for other pages.
        }
      }
      if (isTerminal(event)) {
        this.clearPending(event.taskId);
        this.subscribers.delete(event.taskId);
      }
      return;
    }

    if (isTerminal(event)) {
      this.clearPending(event.taskId);
      this.pending.set(event.taskId, [event]);
      this.total += 1;
      this.enforceGlobalLimit();
      return;
    }

    const existing = this.pending.get(event.taskId);
    if (existing && existing.some((entry) => isTerminal(entry))) return;
    if (existing) {
      existing.push(event);
      this.total += 1;
      this.nonTerminalTotal += 1;
      if (existing.length > this.maxPerTask) {
        existing.shift();
        this.total -= 1;
        this.nonTerminalTotal -= 1;
      }
    } else {
      this.pending.set(event.taskId, [event]);
      this.total += 1;
      this.nonTerminalTotal += 1;
    }
    this.enforceGlobalLimit();
  }

  subscribe(taskId: string, cb: (event: LinkRefreshEvent) => void): Unsubscribe {
    const queued = this.pending.get(taskId);
    if (queued) {
      this.clearPending(taskId);
      for (const event of queued) {
        try {
          cb(event);
        } catch {
          // Replay continues even if the page callback throws.
        }
        if (isTerminal(event)) return () => undefined;
      }
    }

    let set = this.subscribers.get(taskId);
    if (!set) {
      set = new Set();
      this.subscribers.set(taskId, set);
    }
    set.add(cb);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.subscribers.get(taskId);
      if (!current) return;
      current.delete(cb);
      if (current.size === 0) this.subscribers.delete(taskId);
    };
  }

  pendingCount(): number {
    return this.total;
  }

  private clearPending(taskId: string): void {
    const queue = this.pending.get(taskId);
    if (!queue) return;
    this.total -= queue.length;
    for (const event of queue) {
      if (!isTerminal(event)) this.nonTerminalTotal -= 1;
    }
    this.pending.delete(taskId);
  }

  private enforceGlobalLimit(): void {
    // Attempts/progress notifications are best-effort bounded noise. A terminal outcome is the
    // one event the waiting page needs to settle its promise, so it has reserved space outside
    // this FIFO budget. Terminal entries are single-per-task and removed on subscribe.
    while (this.nonTerminalTotal > this.maxTotal) {
      let removed = false;
      for (const [taskId, queue] of this.pending) {
        const index = queue.findIndex((event) => !isTerminal(event));
        if (index < 0) continue;
        queue.splice(index, 1);
        this.total -= 1;
        this.nonTerminalTotal -= 1;
        if (queue.length === 0) this.pending.delete(taskId);
        removed = true;
        break;
      }
      if (!removed) return;
    }
  }
}
