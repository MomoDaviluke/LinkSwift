import { expect, it, vi } from 'vitest';
import { LoginMonitor } from '../../src/main/pan/login-monitor';
import { PANS } from '../../src/shared/pans';

it('shares one scan across all providers, coalesces changes and ignores obsolete results', async () => {
  vi.useFakeTimers();
  try {
    const marker = { domain: '.quark.cn', name: '__puus', value: 'fixture' };
    let resolve!: (rows: typeof marker[]) => void;
    const get = vi.fn().mockResolvedValueOnce([marker])
      .mockImplementationOnce(() => new Promise(r => { resolve = r; }))
      .mockResolvedValue([]);
    const update = vi.fn();
    const monitor = new LoginMonitor(get, update);
    monitor.schedule();
    monitor.schedule();
    await vi.advanceTimersByTimeAsync(150);
    expect(get).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(PANS.length);
    expect(update).toHaveBeenCalledWith('quark', true);
    update.mockClear();
    monitor.schedule();
    await vi.advanceTimersByTimeAsync(150);
    monitor.schedule();
    await vi.advanceTimersByTimeAsync(150);
    resolve([marker]);
    await vi.advanceTimersByTimeAsync(150);
    expect(update).not.toHaveBeenCalledWith('quark', true);
    expect(update).toHaveBeenCalledWith('quark', false);
    monitor.schedule();
    monitor.dispose();
    await vi.advanceTimersByTimeAsync(150);
    expect(get).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it('does not mark quark or uc as logged in when only __pus cookie exists', async () => {
  vi.useFakeTimers();
  try {
    const get = vi.fn().mockResolvedValue([
      { domain: '.quark.cn', name: '__pus', value: 'pus-only-quark' },
      { domain: '.uc.cn', name: '__pus', value: 'pus-only-uc' }
    ]);
    const update = vi.fn();
    const monitor = new LoginMonitor(get, update);

    monitor.changed({}, { domain: '.quark.cn', name: '__pus', value: 'pus-only-quark' });
    monitor.changed({}, { domain: '.uc.cn', name: '__pus', value: 'pus-only-uc' });
    await vi.advanceTimersByTimeAsync(150);
    expect(get).not.toHaveBeenCalled();

    monitor.schedule();
    await vi.advanceTimersByTimeAsync(150);
    expect(update).toHaveBeenCalledWith('quark', false);
    expect(update).toHaveBeenCalledWith('uc', false);
    monitor.dispose();
  } finally { vi.useRealTimers(); }
});

it('marks quark and uc as logged in when non-empty __puus cookie exists on .quark.cn / .uc.cn', async () => {
  vi.useFakeTimers();
  try {
    const get = vi.fn().mockResolvedValue([
      { domain: '.quark.cn', name: '__puus', value: 'quark-puus-token' },
      { domain: '.uc.cn', name: '__puus', value: 'uc-puus-token' }
    ]);
    const update = vi.fn();
    const monitor = new LoginMonitor(get, update);

    monitor.changed({}, { domain: '.quark.cn', name: '__puus', value: 'quark-puus-token' });
    await vi.advanceTimersByTimeAsync(150);
    expect(get).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith('quark', true);
    expect(update).toHaveBeenCalledWith('uc', true);
    monitor.dispose();
  } finally { vi.useRealTimers(); }
});
