import { describe, expect, it, vi } from 'vitest';
import {
  LINK_REFRESH_EVENT_CHANNEL,
  PanTaskEventRouter,
  isTerminalLinkRefreshEvent,
  shouldReleasePanTaskOwner
} from '../../src/main/pan/pan-task-events';
import type { LinkRefreshEvent } from '../../src/main/pan/link-refresh';

function owner() {
  return { webContents: { isDestroyed: () => false, send: vi.fn() } };
}

function event(taskId: string, outcome: LinkRefreshEvent['outcome'], attempt = 1): LinkRefreshEvent {
  return { taskId, panId: 'baidu', attempt, outcome, ...(outcome === 'exhausted' ? { errorCode: 'UPSTREAM' } : {}) };
}

describe('pan task owner lifecycle', () => {
  it('keeps an eligible Baidu expired owner but releases ordinary terminal states', () => {
    const ref = { panId: 'baidu' as const, fileId: '123', scope: 'drive' as const };
    expect(shouldReleasePanTaskOwner({ panId: 'baidu', sourceRef: ref, status: 'expired' })).toBe(false);
    expect(shouldReleasePanTaskOwner({ panId: 'baidu', sourceRef: { ...ref, scope: 'share' }, status: 'expired' })).toBe(true);
    expect(shouldReleasePanTaskOwner({ panId: 'quark', status: 'expired' })).toBe(true);
    for (const status of ['completed', 'error', 'canceled'] as const) {
      expect(shouldReleasePanTaskOwner({ panId: 'baidu', sourceRef: ref, status })).toBe(true);
    }
    expect(shouldReleasePanTaskOwner({ panId: 'baidu', sourceRef: ref, status: 'downloading' })).toBe(false);
  });

  it('recognizes exhausted and aborted as terminal refresh events', () => {
    expect(isTerminalLinkRefreshEvent({ outcome: 'exhausted' })).toBe(true);
    expect(isTerminalLinkRefreshEvent({ outcome: 'aborted' })).toBe(true);
    expect(isTerminalLinkRefreshEvent({ outcome: 'attempt' })).toBe(false);
    expect(isTerminalLinkRefreshEvent({ outcome: 'refreshed' })).toBe(false);
  });

  it('buffers events arriving before the owner is registered and flushes them in order', () => {
    const router = new PanTaskEventRouter<ReturnType<typeof owner>>();
    router.notify(event('task-a', 'attempt', 1));
    router.notify(event('task-a', 'refreshed', 1));
    expect(router.hasPending('task-a')).toBe(true);
    const target = owner();
    router.register('task-a', target);
    expect(target.webContents.send.mock.calls).toEqual([
      [LINK_REFRESH_EVENT_CHANNEL, event('task-a', 'attempt', 1)],
      [LINK_REFRESH_EVENT_CHANNEL, event('task-a', 'refreshed', 1)]
    ]);
    expect(router.hasPending('task-a')).toBe(false);
    expect(router.getOwner('task-a')).toBe(target);
  });

  it('delivers an early terminal to a late owner and immediately releases it', () => {
    const router = new PanTaskEventRouter<ReturnType<typeof owner>>();
    router.notify(event('task-early', 'exhausted'));
    router.notify(event('task-early', 'attempt', 2));
    const target = owner();
    router.register('task-early', target);
    expect(target.webContents.send).toHaveBeenCalledTimes(1);
    expect(target.webContents.send.mock.calls[0][1]).toMatchObject({ outcome: 'exhausted', errorCode: 'UPSTREAM' });
    expect(router.getOwner('task-early')).toBeUndefined();
    expect(router.pendingCount()).toBe(0);
  });

  it('delivers to an existing owner and drops ownership on exhausted or aborted', () => {
    const router = new PanTaskEventRouter<ReturnType<typeof owner>>();
    const target = owner();
    router.register('task-live', target);
    router.notify(event('task-live', 'attempt'));
    router.notify(event('task-live', 'aborted'));
    router.notify(event('task-live', 'attempt', 2));
    expect(target.webContents.send.mock.calls.map((call) => call[1])).toEqual([
      event('task-live', 'attempt'),
      event('task-live', 'aborted')
    ]);
    expect(router.getOwner('task-live')).toBeUndefined();
    expect(router.hasPending('task-live')).toBe(false);
  });

  it('forget removes both owner and pending events, as used when a waiting task is removed', () => {
    const router = new PanTaskEventRouter<ReturnType<typeof owner>>();
    const target = owner();
    router.register('task-removed', target);
    router.notify(event('task-removed', 'attempt'));
    router.forget('task-removed');
    expect(target.webContents.send).toHaveBeenCalledTimes(1);
    router.notify(event('task-removed', 'aborted'));
    expect(router.getOwner('task-removed')).toBeUndefined();
    expect(router.hasPending('task-removed')).toBe(false);
  });

  it('bounds pending events and skips destroyed owners', () => {
    const router = new PanTaskEventRouter<ReturnType<typeof owner>>({ maxPending: 2 });
    router.notify(event('a', 'attempt', 1));
    router.notify(event('b', 'attempt', 1));
    router.notify(event('c', 'attempt', 1));
    expect(router.pendingCount()).toBe(2);
    expect(router.hasPending('a')).toBe(false);
    const dead = { webContents: { isDestroyed: () => true, send: vi.fn() } };
    router.register('b', dead);
    expect(dead.webContents.send).not.toHaveBeenCalled();
    expect(router.getOwner('b')).toBeUndefined();
  });

  it('never drops a buffered terminal event when the pending budget is exceeded', () => {
    const router = new PanTaskEventRouter<ReturnType<typeof owner>>({ maxPending: 1 });
    router.notify(event('noise', 'attempt', 1));
    router.notify(event('first-failure', 'exhausted'));
    router.notify(event('second-failure', 'aborted'));

    const first = owner();
    const second = owner();
    router.register('first-failure', first);
    router.register('second-failure', second);
    expect(first.webContents.send).toHaveBeenCalledTimes(1);
    expect(first.webContents.send.mock.calls[0][1]).toMatchObject({
      taskId: 'first-failure',
      outcome: 'exhausted'
    });
    expect(second.webContents.send).toHaveBeenCalledTimes(1);
    expect(second.webContents.send.mock.calls[0][1]).toMatchObject({
      taskId: 'second-failure',
      outcome: 'aborted'
    });
  });

  it('reserves terminal slots while bounding only non-terminal progress events', () => {
    const router = new PanTaskEventRouter<ReturnType<typeof owner>>({ maxPending: 2 });
    router.notify(event('early', 'exhausted'));
    router.notify(event('a', 'attempt', 1));
    router.notify(event('b', 'attempt', 1));
    router.notify(event('c', 'attempt', 1));

    expect(router.hasPending('early')).toBe(true);
    expect(router.hasPending('a')).toBe(false);
    expect(router.hasPending('b')).toBe(true);
    expect(router.hasPending('c')).toBe(true);
    const target = owner();
    router.register('early', target);
    expect(target.webContents.send).toHaveBeenCalledTimes(1);
  });
});
