import { expect, it, vi } from 'vitest';
import { LoginMonitor } from '../../src/main/pan/login-monitor';
import { PANS } from '../../src/shared/pans';

it('shares one scan across all providers, coalesces changes and ignores obsolete results', async () => {
  vi.useFakeTimers();
  try {
    const pan = PANS.find(p => p.id === 'quark')!;
    const marker = {domain:'.quark.cn', name:pan.authCookieNames[0], value:'fixture'};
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
