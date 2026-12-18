import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigStore, createDefaultConfig } from '../../src/main/store/config-store';
import type { ThemeMode } from '../../src/shared/types';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-config-store-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('createDefaultConfig', () => {
  it('reads old settings, saves compact independently and rejects unknown densities', async () => {
    const dir = makeTempDir();
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({theme: 'dark', downloadDensity: 'broken'}));
    const store = new ConfigStore(path, dir);
    expect(store.get().downloadDensity).toBe('standard');
    await store.update({downloadDensity: 'compact'});
    await store.update({defaultThreads: 12});
    await store.flush();
    expect(new ConfigStore(path, dir).get()).toMatchObject({theme:'dark', downloadDensity:'compact', defaultThreads:12});
  });
  it('returns expected default values with provided downloadDir', () => {
    const cfg = createDefaultConfig('D:\\Downloads');
    expect(cfg).toEqual({
      downloadDir: 'D:\\Downloads',
      defaultThreads: 8,
      maxConcurrentTasks: 3,
      speedLimitBps: 0,
      theme: 'light',
      downloadDensity: 'standard',
      minimizeToTray: false,
      autoInterceptScriptDownload: true,
      adaptiveConcurrency: true,
      external: {
        aria2: [
          {
            id: 'default-aria2',
            name: '本地 Aria2',
            rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
            secret: '',
            dir: '',
            isDefault: true
          }
        ],
        bitcomet: {
          rpcUrl: 'http://127.0.0.1:8080/panel/task_add_httpftp_result',
          username: '',
          password: '',
          dir: ''
        },
        abdm: {
          rpcUrl: 'http://127.0.0.1:15151',
          apiKey: '',
          dir: ''
        },
        idm: {
          exePath: '',
          dir: ''
        }
      }
    });
  });
});

describe('ConfigStore', () => {
  it('initializes with defaults when file is missing and returns deep clones from get()', () => {
    const dir = makeTempDir();
    const store = new ConfigStore(join(dir, 'config.json'), 'C:\\DL');

    const snapshot = store.get();
    expect(snapshot.downloadDir).toBe('C:\\DL');
    snapshot.defaultThreads = 1;
    snapshot.external.aria2[0].name = 'mutated';
    snapshot.external.abdm.apiKey = 'leaked';

    const fresh = store.get();
    expect(fresh.defaultThreads).toBe(8);
    expect(fresh.external.aria2[0].name).toBe('本地 Aria2');
    expect(fresh.external.abdm.apiKey).toBe('');
  });

  it('falls back to defaults on corrupted JSON and normalizes out-of-range loaded values', () => {
    const dir = makeTempDir();
    const corruptFile = join(dir, 'corrupt.json');
    writeFileSync(corruptFile, '{{{bad', 'utf8');

    const corruptStore = new ConfigStore(corruptFile, 'C:\\DL');
    expect(corruptStore.get()).toEqual(createDefaultConfig('C:\\DL'));

    const dirtyFile = join(dir, 'dirty.json');
    writeFileSync(
      dirtyFile,
      JSON.stringify({
        downloadDir: '   ',
        defaultThreads: 99,
        maxConcurrentTasks: 0,
        speedLimitBps: -100,
        theme: 'neon',
        minimizeToTray: 'yes',
        external: {
          aria2: [
            { id: 'a1', name: 'A1', rpcUrl: 'http://127.0.0.1:6800/jsonrpc', secret: '', dir: '', isDefault: false },
            { id: 'a2', name: 'A2', rpcUrl: 'http://127.0.0.1:6801/jsonrpc', secret: '', dir: '', isDefault: false }
          ],
          abdm: { apiKey: 'k1' }
        }
      }),
      'utf8'
    );

    const loaded = new ConfigStore(dirtyFile, 'C:\\DL').get();
    expect(loaded.downloadDir).toBe('C:\\DL');
    expect(loaded.defaultThreads).toBe(64);
    expect(loaded.maxConcurrentTasks).toBe(1);
    expect(loaded.speedLimitBps).toBe(0);
    expect(loaded.theme).toBe('light');
    expect(loaded.minimizeToTray).toBe(false);
    expect(loaded.external.aria2.map((s) => s.isDefault)).toEqual([true, false]);
    expect(loaded.external.abdm).toEqual({
      rpcUrl: 'http://127.0.0.1:15151',
      apiKey: 'k1',
      dir: ''
    });
  });

  it('deep-merges updates and clamps numeric/enum boundaries', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const store = new ConfigStore(file, 'C:\\DL');

    await store.update({
      defaultThreads: 0,
      maxConcurrentTasks: -1,
      speedLimitBps: -5,
      theme: 'dark'
    });
    expect(store.get().defaultThreads).toBe(1);
    expect(store.get().maxConcurrentTasks).toBe(1);
    expect(store.get().speedLimitBps).toBe(0);
    expect(store.get().theme).toBe('dark');

    await store.update({
      defaultThreads: 99,
      maxConcurrentTasks: 20,
      speedLimitBps: 1024.9,
      theme: 'system'
    });
    expect(store.get().defaultThreads).toBe(64);
    expect(store.get().maxConcurrentTasks).toBe(5);
    expect(store.get().speedLimitBps).toBe(1024);
    expect(store.get().theme).toBe('system');

    await store.update({
      defaultThreads: Number.NaN,
      speedLimitBps: Number.NaN,
      theme: 'invalid-theme' as ThemeMode,
      external: {
        bitcomet: { username: 'admin' },
        idm: { dir: 'E:\\IDM' }
      }
    });
    const afterInvalid = store.get();
    expect(afterInvalid.defaultThreads).toBe(1);
    expect(afterInvalid.speedLimitBps).toBe(0);
    expect(afterInvalid.theme).toBe('system');
    expect(afterInvalid.external.bitcomet).toEqual({
      rpcUrl: 'http://127.0.0.1:8080/panel/task_add_httpftp_result',
      username: 'admin',
      password: '',
      dir: ''
    });
    expect(afterInvalid.external.idm).toEqual({ exePath: '', dir: 'E:\\IDM' });
    expect(afterInvalid.external.aria2).toHaveLength(1);
  });

  it('enforces single isDefault in non-empty aria2 list and allows empty list', async () => {
    const dir = makeTempDir();
    const store = new ConfigStore(join(dir, 'config.json'), 'C:\\DL');

    // None true -> first becomes true
    await store.update({
      external: {
        aria2: [
          { id: '1', name: 'One', rpcUrl: 'http://a/jsonrpc', secret: '', dir: '', isDefault: false },
          { id: '2', name: 'Two', rpcUrl: 'http://b/jsonrpc', secret: '', dir: '', isDefault: false }
        ]
      }
    });
    expect(store.get().external.aria2.map((s) => s.isDefault)).toEqual([true, false]);

    // Multiple true -> only first true survives
    await store.update({
      external: {
        aria2: [
          { id: '1', name: 'One', rpcUrl: 'http://a/jsonrpc', secret: '', dir: '', isDefault: false },
          { id: '2', name: 'Two', rpcUrl: 'http://b/jsonrpc', secret: '', dir: '', isDefault: true },
          { id: '3', name: 'Three', rpcUrl: 'http://c/jsonrpc', secret: '', dir: '', isDefault: true }
        ]
      }
    });
    expect(store.get().external.aria2.map((s) => s.isDefault)).toEqual([false, true, false]);

    // Empty list remains empty
    await store.update({ external: { aria2: [] } });
    expect(store.get().external.aria2).toEqual([]);
  });

  it('persists updates across store reloads', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const store = new ConfigStore(file, 'C:\\DL');

    await Promise.all([
      store.update({ defaultThreads: 12 }),
      store.update({ theme: 'dark', minimizeToTray: true }),
      store.update({ external: { abdm: { rpcUrl: 'http://127.0.0.1:19999', apiKey: 'xyz' } } })
    ]);
    await store.flush();

    const reloaded = new ConfigStore(file, 'C:\\Other');
    expect(reloaded.get().defaultThreads).toBe(12);
    expect(reloaded.get().theme).toBe('dark');
    expect(reloaded.get().minimizeToTray).toBe(true);
    expect(reloaded.get().downloadDir).toBe('C:\\DL');
    expect(reloaded.get().external.abdm).toEqual({
      rpcUrl: 'http://127.0.0.1:19999',
      apiKey: 'xyz',
      dir: ''
    });
  });

  it('defaults adaptiveConcurrency to true and persists boolean updates', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const store = new ConfigStore(file, 'C:\\DL');

    expect(store.get().adaptiveConcurrency).toBe(true);
    await store.update({ adaptiveConcurrency: false });
    expect(store.get().adaptiveConcurrency).toBe(false);
    await store.flush();

    const reloaded = new ConfigStore(file, 'C:\\DL');
    expect(reloaded.get().adaptiveConcurrency).toBe(false);
  });

  it('falls back adaptiveConcurrency to true when legacy config omits or corrupts it', () => {
    const dir = makeTempDir();
    const missingFile = join(dir, 'missing-field.json');
    writeFileSync(missingFile, JSON.stringify({ defaultThreads: 12 }), 'utf8');
    expect(new ConfigStore(missingFile, 'C:\\DL').get().adaptiveConcurrency).toBe(true);

    const invalidFile = join(dir, 'invalid-field.json');
    writeFileSync(invalidFile, JSON.stringify({ adaptiveConcurrency: 'invalid' }), 'utf8');
    expect(new ConfigStore(invalidFile, 'C:\\DL').get().adaptiveConcurrency).toBe(true);
  });

  it('preserves existing adaptiveConcurrency value when update receives a non-boolean', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const store = new ConfigStore(file, 'C:\\DL');

    await store.update({ adaptiveConcurrency: false });
    expect(store.get().adaptiveConcurrency).toBe(false);

    await store.update({ adaptiveConcurrency: 'invalid' as unknown as boolean });
    expect(store.get().adaptiveConcurrency).toBe(false);
    await store.flush();

    expect(new ConfigStore(file, 'C:\\DL').get().adaptiveConcurrency).toBe(false);
  });
});
