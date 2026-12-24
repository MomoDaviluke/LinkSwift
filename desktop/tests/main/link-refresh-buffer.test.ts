import { describe, expect, it, vi } from 'vitest';
import { LinkRefreshEventBuffer } from '../../src/preload/link-refresh-buffer';
import type { LinkRefreshEvent } from '../../src/main/pan/link-refresh';

function event(taskId: string, outcome: LinkRefreshEvent['outcome'], attempt = 1): LinkRefreshEvent {
  return { taskId, panId: 'baidu', attempt, outcome, ...(outcome === 'exhausted' ? { errorCode: 'UPSTREAM' } : {}) };
}

describe('LinkRefreshEventBuffer', () => {
  it('replays an early terminal event to a late subscriber and then detaches', () => {
    const buffer = new LinkRefreshEventBuffer();
    buffer.accept(event('a', 'exhausted'));
    const callback = vi.fn();
    const unsubscribe = buffer.subscribe('a', callback);
    expect(callback).toHaveBeenCalledWith(event('a', 'exhausted'));
    expect(buffer.pendingCount()).toBe(0);
    unsubscribe();
    buffer.accept(event('a', 'exhausted'));
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('keeps only the latest terminal event when a terminal replaces buffered attempts', () => {
    const buffer = new LinkRefreshEventBuffer();
    buffer.accept(event('a', 'attempt', 1));
    buffer.accept(event('a', 'attempt', 2));
    buffer.accept(event('a', 'aborted', 2));
    const seen: string[] = [];
    buffer.subscribe('a', (item) => seen.push(item.outcome));
    expect(seen).toEqual(['aborted']);
  });

  it('never mixes events between task ids', () => {
    const buffer = new LinkRefreshEventBuffer();
    buffer.accept(event('a', 'exhausted'));
    buffer.accept(event('b', 'exhausted'));
    const callback = vi.fn();
    buffer.subscribe('a', callback);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0].taskId).toBe('a');
    expect(buffer.pendingCount()).toBe(1);
  });

  it('drops non-terminal events that arrive after a buffered terminal and relays live events', () => {
    const buffer = new LinkRefreshEventBuffer();
    buffer.accept(event('a', 'exhausted'));
    buffer.accept(event('a', 'attempt', 2));
    const callback = vi.fn();
    buffer.subscribe('a', callback);
    expect(callback).toHaveBeenCalledTimes(1);
    buffer.accept(event('b', 'attempt'));
    const live = vi.fn();
    const unsubscribe = buffer.subscribe('b', live);
    buffer.accept(event('b', 'refreshed'));
    buffer.accept(event('b', 'aborted'));
    buffer.accept(event('b', 'attempt', 9));
    expect(live.mock.calls.map((call) => call[0].outcome)).toEqual(['attempt', 'refreshed', 'aborted']);
    unsubscribe();
  });

  it('bounds per-task and global buffering by dropping the oldest entries', () => {
    const buffer = new LinkRefreshEventBuffer({ maxPerTask: 2, maxTotal: 3 });
    buffer.accept(event('a', 'attempt', 1));
    buffer.accept(event('a', 'attempt', 2));
    buffer.accept(event('a', 'attempt', 3));
    expect(buffer.pendingCount()).toBe(2);
    const seen: number[] = [];
    buffer.subscribe('a', (item) => seen.push(item.attempt));
    expect(seen).toEqual([2, 3]);

    buffer.accept(event('b', 'attempt', 1));
    buffer.accept(event('c', 'attempt', 1));
    buffer.accept(event('d', 'attempt', 1));
    expect(buffer.pendingCount()).toBe(3);
    buffer.accept(event('e', 'attempt', 1));
    expect(buffer.pendingCount()).toBe(3);
    const evicted = vi.fn();
    buffer.subscribe('b', evicted);
    expect(evicted).not.toHaveBeenCalled();
    buffer.subscribe('c', vi.fn());
    buffer.subscribe('d', vi.fn());
    buffer.subscribe('e', vi.fn());
  });

  it('never evicts an early terminal in favour of progress noise', () => {
    const buffer = new LinkRefreshEventBuffer({ maxPerTask: 1, maxTotal: 1 });
    buffer.accept(event('noise', 'attempt', 1));
    buffer.accept(event('first-failure', 'exhausted'));
    buffer.accept(event('second-failure', 'aborted'));

    const first = vi.fn();
    const second = vi.fn();
    buffer.subscribe('first-failure', first);
    buffer.subscribe('second-failure', second);
    expect(first).toHaveBeenCalledWith(event('first-failure', 'exhausted'));
    expect(second).toHaveBeenCalledWith(event('second-failure', 'aborted'));
  });

  it('keeps terminals reserved while evicting only non-terminal events at the global limit', () => {
    const buffer = new LinkRefreshEventBuffer({ maxPerTask: 4, maxTotal: 1 });
    buffer.accept(event('early', 'exhausted'));
    buffer.accept(event('a', 'attempt', 1));
    buffer.accept(event('b', 'attempt', 1));

    const early = vi.fn();
    buffer.subscribe('early', early);
    expect(early).toHaveBeenCalledWith(event('early', 'exhausted'));
    const evicted = vi.fn();
    buffer.subscribe('a', evicted);
    expect(evicted).not.toHaveBeenCalled();
    const kept = vi.fn();
    buffer.subscribe('b', kept);
    expect(kept).toHaveBeenCalledWith(event('b', 'attempt', 1));
  });

  it('unsubscribes one callback without affecting another', () => {
    const buffer = new LinkRefreshEventBuffer();
    const first = vi.fn();
    const second = vi.fn();
    const off = buffer.subscribe('a', first);
    buffer.subscribe('a', second);
    off();
    buffer.accept(event('a', 'refreshed'));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
