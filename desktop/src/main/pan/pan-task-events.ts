import type { DownloadTaskSnapshot } from '../../shared/types';
import { canAutoRefreshBaiduTask } from '../../shared/pan-acceleration';
import type { LinkRefreshEvent } from './link-refresh';

const TERMINAL_DOWNLOAD_STATUSES = new Set<DownloadTaskSnapshot['status']>([
  'completed',
  'error',
  'canceled',
  'expired'
]);

/** A Baidu "my drive" task may sit in expired while its link is refreshed; keep its page owner. */
export function shouldReleasePanTaskOwner(
  task: Pick<DownloadTaskSnapshot, 'panId' | 'sourceRef' | 'status'>
): boolean {
  if (task.status === 'expired' && canAutoRefreshBaiduTask(task)) return false;
  return TERMINAL_DOWNLOAD_STATUSES.has(task.status);
}

export function isTerminalLinkRefreshEvent(event: Pick<LinkRefreshEvent, 'outcome'>): boolean {
  return event.outcome === 'exhausted' || event.outcome === 'aborted';
}

export interface PanTaskOwnerLike {
  webContents: {
    isDestroyed(): boolean;
    send(channel: string, ...args: unknown[]): void;
  };
}

export const LINK_REFRESH_EVENT_CHANNEL = 'gm:link-refresh-event';

/**
 * Owns pan-page task ownership plus the bounded early-event replay buffer.
 *
 * Exhausted/aborted can be produced before the enqueue invoke response reaches the page, and even
 * before the IPC layer registers its owner. Events for an unowned task are kept (terminal events
 * replace the queue) and flushed synchronously at registration.
 */
export class PanTaskEventRouter<T extends PanTaskOwnerLike> {
  private readonly owners = new Map<string, T>();
  private readonly pending = new Map<string, LinkRefreshEvent[]>();
  private readonly maxPending: number;
  /** Task ids that already produced a terminal event; late non-terminal telemetry is dropped. */
  private readonly settled = new Set<string>();
  private readonly maxSettled: number;

  constructor(options: { maxPending?: number } = {}) {
    this.maxPending = Math.max(1, Math.floor(options.maxPending ?? 128));
    this.maxSettled = Math.max(64, this.maxPending * 4);
  }

  register(taskId: string, owner: T): void {
    const queued = this.pending.get(taskId);
    this.pending.delete(taskId);
    if (owner.webContents.isDestroyed()) return;
    if (this.settled.has(taskId) && (!queued || queued.length === 0)) return;
    this.owners.set(taskId, owner);
    if (!queued || queued.length === 0) return;
    for (const event of queued) {
      if (owner.webContents.isDestroyed()) {
        this.owners.delete(taskId);
        return;
      }
      owner.webContents.send(LINK_REFRESH_EVENT_CHANNEL, event);
      if (isTerminalLinkRefreshEvent(event)) {
        this.owners.delete(taskId);
        return;
      }
    }
  }

  notify(event: LinkRefreshEvent): void {
    const owner = this.owners.get(event.taskId);
    const terminal = isTerminalLinkRefreshEvent(event);
    if (this.settled.has(event.taskId)) {
      // The page already received (or has buffered) its terminal event. A stale non-terminal
      // telemetry item must not recreate an orphaned pending queue or owner.
      return;
    }
    if (owner) {
      if (owner.webContents.isDestroyed()) {
        this.owners.delete(event.taskId);
        this.pending.delete(event.taskId);
        return;
      }
      owner.webContents.send(LINK_REFRESH_EVENT_CHANNEL, event);
      if (terminal) {
        this.owners.delete(event.taskId);
        this.pending.delete(event.taskId);
        this.markSettled(event.taskId);
      }
      return;
    }

    if (terminal) {
      // A terminal event supersedes every queued attempt for this task.
      this.pending.delete(event.taskId);
      this.pending.set(event.taskId, [event]);
      this.markSettled(event.taskId);
      this.enforcePendingLimit();
      return;
    }
    const queue = this.pending.get(event.taskId);
    if (queue && queue.some((entry) => isTerminalLinkRefreshEvent(entry))) return;
    if (queue) queue.push(event);
    else this.pending.set(event.taskId, [event]);
    this.enforcePendingLimit();
  }

  getOwner(taskId: string): T | undefined {
    return this.owners.get(taskId);
  }

  /** Remove ownership without replaying anything (cancel initiated by the page, dispose, etc.). */
  forget(taskId: string): void {
    this.owners.delete(taskId);
    this.pending.delete(taskId);
    // Terminal tombstone: a late refresh event for a canceled/removed task must not recreate a
    // pending queue or attach an owner after the fact. The tombstone set is bounded FIFO.
    this.markSettled(taskId);
  }

  hasPending(taskId: string): boolean {
    return (this.pending.get(taskId)?.length ?? 0) > 0;
  }

  pendingCount(): number {
    let total = 0;
    for (const queue of this.pending.values()) total += queue.length;
    return total;
  }

  clear(): void {
    this.owners.clear();
    this.pending.clear();
    this.settled.clear();
  }

  private markSettled(taskId: string): void {
    if (this.settled.has(taskId)) return;
    this.settled.add(taskId);
    while (this.settled.size > this.maxSettled) {
      const oldest = this.settled.values().next();
      if (oldest.done) return;
      this.settled.delete(oldest.value);
    }
  }

  private enforcePendingLimit(): void {
    // maxPending bounds only progress noise. An early terminal event is the one result that lets
    // the page settle its pending download promise; evicting it would hang that page forever.
    // Terminal entries are one per task, are never added to a live owner, and are reclaimed by
    // register()/forget()/clear(), so keeping them out of FIFO eviction cannot drop a settlement.
    let nonTerminal = 0;
    for (const queue of this.pending.values()) {
      for (const event of queue) {
        if (!isTerminalLinkRefreshEvent(event)) nonTerminal += 1;
      }
    }
    while (nonTerminal > this.maxPending) {
      for (const [taskId, queue] of this.pending) {
        const index = queue.findIndex((event) => !isTerminalLinkRefreshEvent(event));
        if (index < 0) continue;
        queue.splice(index, 1);
        nonTerminal -= 1;
        if (queue.length === 0) this.pending.delete(taskId);
        break;
      }
    }
  }
}
