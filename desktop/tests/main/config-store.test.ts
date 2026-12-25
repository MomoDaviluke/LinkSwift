import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigStore,
  DEFAULT_FOCUS_SPEED_LIMIT_BPS,
  MAX_FOCUS_SPEED_LIMIT_BPS,
  MIN_FOCUS_SPEED_LIMIT_BPS,
  createDefaultConfig,
  resolveEffectiveSpeedLimitBps
} from '../../src/main/store/config-store';
import {
  buildPortableBackup,
  mergeImportedConfig
} from '../../src/main/store/portable-backup';
import {
  resetSecretFallbackWarnings,
  type SecretCipher
} from '../../src/main/store/secret-codec';
import { PANS } from '../../src/shared/pans';
import type { PanId, StartupViewMode, ThemeMode } from '../../src/shared/types';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkswift-config-store-'));
  tempDirs.push(dir);
  return dir;
}

function makeFakeCipher(available = true): SecretCipher {
  const key = 0x5a;
  return {
    isEncryptionAvailable: () => available,
    encrypt: (plain: string) =>
      Buffer.from(Buffer.from(plain, 'utf8').map((byte) => byte ^ key)).toString('hex'),
    decrypt: (cipherText: string) =>
      Buffer.from(Buffer.from(cipherText, 'hex').map((byte) => byte ^ key)).toString('utf8')
  };
}

interface DiskExternalConfig {
  aria2: Array<{
    id: string;
    name: string;
    rpcUrl: string;
    secret: string;
    dir: string;
    isDefault: boolean;
  }>;
  bitcomet: { rpcUrl: string; username: string; password: string; dir: string };
  abdm: { rpcUrl: string; apiKey: string; dir: string };
}

function readDiskConfig(file: string): { theme: string; external: DiskExternalConfig } {
  return JSON.parse(readFileSync(file, 'utf8')) as {
    theme: string;
    external: DiskExternalConfig;
  };
}

const ARIA2_URL = 'http://127.0.0.1:6800/jsonrpc';
const BITCOMET_URL = 'http://127.0.0.1:8080/panel/task_add_httpftp_result';
const ABDM_URL = 'http://127.0.0.1:15151';

async function seedEncryptedConfig(file: string, cipher: SecretCipher): Promise<void> {
  const store = new ConfigStore(file, 'C:\\DL', cipher);
  await store.update({
    external: {
      aria2: [
        {
          id: 'a1',
          name: 'A1',
          rpcUrl: ARIA2_URL,
          secret: 'aria2-locked-secret',
          dir: '',
          isDefault: true
        }
      ],
      bitcomet: { password: 'bitcomet-locked-secret' },
      abdm: { apiKey: 'abdm-locked-secret' }
    }
  });
  await store.flush();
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
      defaultThreads: 16,
      maxConcurrentTasks: 3,
      speedLimitBps: 0,
      focusModeEnabled: false,
      focusModeSpeedLimitBps: DEFAULT_FOCUS_SPEED_LIMIT_BPS,
      theme: 'light',
      downloadDensity: 'standard',
      minimizeToTray: false,
      autoInterceptScriptDownload: true,
      adaptiveConcurrency: true,
      startupView: 'hub',
      panOrder: PANS.map((pan) => pan.id),
      hiddenPans: [],
      customSites: [],
      viewIdleTimeoutMinutes: 5,
      hibernateOnTray: true,
      archiveByPan: false,
      clipboardWatch: true,
      notifyOnComplete: true,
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
    expect(fresh.defaultThreads).toBe(16);
    expect(fresh.external.aria2[0].name).toBe('本地 Aria2');
    expect(fresh.external.abdm.apiKey).toBe('');
  });

  it('falls back to defaults on corrupted JSON and normalizes out-of-range loaded values', async () => {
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

    const dirtyStore = new ConfigStore(dirtyFile, 'C:\\DL');
    const loaded = dirtyStore.get();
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
    // Legacy plaintext migration is scheduled on load; wait for it before afterEach deletes the dir.
    await dirtyStore.flush();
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

  it('normalizes v1.1 hub, panOrder, hiddenPans, customSites, and hibernation/archive fields', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'v11.json');

    writeFileSync(
      file,
      JSON.stringify({
        startupView: 'invalid-mode',
        panOrder: ['quark', 'baidu', 'quark', 'not-a-pan'],
        hiddenPans: ['xunlei', 'xunlei', 'bogus', 'uc'],
        customSites: [
          { id: 'alist', name: '  My AList  ', url: 'https://alist.example.com', accentColor: '#2563EB' },
          { id: 'bad-js', name: 'XSS', url: 'javascript:alert(1)' },
          { id: 'bad-file', name: 'Local', url: 'file:///C:/Windows/win.ini' },
          { id: 'bad-data', name: 'Data', url: 'data:text/html,hi' },
          { id: 'bad-creds', name: 'Creds', url: 'https://user:secret@nas.example.com' },
          { id: '', name: '', url: 'http://192.168.1.10:5244', accentColor: 'not-a-color' }
        ],
        viewIdleTimeoutMinutes: 120,
        hibernateOnTray: 'nope',
        archiveByPan: true,
        clipboardWatch: false,
        notifyOnComplete: 'nope'
      }),
      'utf8'
    );

    const store = new ConfigStore(file, 'C:\\DL');
    const loaded = store.get();

    expect(loaded.startupView).toBe('hub');
    expect(loaded.panOrder.slice(0, 2)).toEqual(['quark', 'baidu']);
    expect(loaded.panOrder).toHaveLength(PANS.length);
    expect(new Set(loaded.panOrder).size).toBe(PANS.length);
    expect(loaded.hiddenPans).toEqual(['xunlei', 'uc']);
    expect(loaded.customSites).toHaveLength(2);
    expect(loaded.customSites[0]).toEqual({
      id: 'alist',
      name: 'My AList',
      url: 'https://alist.example.com',
      accentColor: '#2563EB'
    });
    expect(loaded.customSites[1]).toMatchObject({
      name: '192.168.1.10',
      url: 'http://192.168.1.10:5244'
    });
    expect(loaded.customSites[1].id.length).toBeGreaterThan(0);
    expect(loaded.customSites[1].accentColor).toBeUndefined();
    expect(loaded.viewIdleTimeoutMinutes).toBe(60);
    expect(loaded.hibernateOnTray).toBe(true);
    expect(loaded.archiveByPan).toBe(true);
    expect(loaded.clipboardWatch).toBe(false);
    expect(loaded.notifyOnComplete).toBe(true);

    // Updates clamp timeout to 0..60, cap customSites at 12, and validate startupView
    const fifteenSites = Array.from({ length: 15 }, (_, idx) => ({
      id: `s-${idx}`,
      name: `Site ${idx}`,
      url: `https://site-${idx}.example.com`
    }));

    await store.update({
      startupView: 'last-pan' as StartupViewMode,
      viewIdleTimeoutMinutes: -5,
      customSites: fifteenSites,
      hiddenPans: ['baidu', 'invalid' as unknown as PanId],
      hibernateOnTray: false,
      notifyOnComplete: false
    });

    const updated = store.get();
    expect(updated.startupView).toBe('last-pan');
    expect(updated.viewIdleTimeoutMinutes).toBe(0);
    expect(updated.customSites).toHaveLength(12);
    expect(updated.hiddenPans).toEqual(['baidu']);
    expect(updated.hibernateOnTray).toBe(false);
    expect(updated.notifyOnComplete).toBe(false);

    // NaN preserves previous valid timeout instead of corrupting
    await store.update({ viewIdleTimeoutMinutes: 15 });
    await store.update({ viewIdleTimeoutMinutes: Number.NaN });
    expect(store.get().viewIdleTimeoutMinutes).toBe(15);

    await store.flush();
    const reloaded = new ConfigStore(file, 'C:\\DL').get();
    expect(reloaded.startupView).toBe('last-pan');
    expect(reloaded.viewIdleTimeoutMinutes).toBe(15);
    expect(reloaded.customSites).toHaveLength(12);
  });

  it('normalizes focusModeEnabled and focusModeSpeedLimitBps and computes effective speed limit without clobbering speedLimitBps', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'focus.json');
    const store = new ConfigStore(file, 'C:\\DL');

    expect(store.get().focusModeEnabled).toBe(false);
    expect(store.get().focusModeSpeedLimitBps).toBe(DEFAULT_FOCUS_SPEED_LIMIT_BPS);
    expect(resolveEffectiveSpeedLimitBps(store.get())).toBe(0);

    // Enable focus mode while regular speedLimitBps is 50 MiB/s -> regular limit stays intact
    await store.update({
      speedLimitBps: 50 * 1024 * 1024,
      focusModeEnabled: true,
      focusModeSpeedLimitBps: 3 * 1024 * 1024
    });
    expect(store.get().speedLimitBps).toBe(50 * 1024 * 1024);
    expect(resolveEffectiveSpeedLimitBps(store.get())).toBe(3 * 1024 * 1024);

    // Disable focus mode -> exact previous speedLimitBps is restored
    await store.update({ focusModeEnabled: false });
    expect(resolveEffectiveSpeedLimitBps(store.get())).toBe(50 * 1024 * 1024);

    // Clamping boundaries & invalid inputs
    await store.update({ focusModeSpeedLimitBps: 100 });
    expect(store.get().focusModeSpeedLimitBps).toBe(MIN_FOCUS_SPEED_LIMIT_BPS);

    await store.update({ focusModeSpeedLimitBps: 999 * 1024 * 1024 * 1024 });
    expect(store.get().focusModeSpeedLimitBps).toBe(MAX_FOCUS_SPEED_LIMIT_BPS);

    await store.update({ focusModeSpeedLimitBps: Number.NaN });
    expect(store.get().focusModeSpeedLimitBps).toBe(MAX_FOCUS_SPEED_LIMIT_BPS);

    await store.update({ focusModeEnabled: 'yes' as unknown as boolean });
    expect(store.get().focusModeEnabled).toBe(false);

    await store.flush();
    expect(new ConfigStore(file, 'C:\\DL').get().focusModeSpeedLimitBps).toBe(
      MAX_FOCUS_SPEED_LIMIT_BPS
    );
  });

  it('encrypts external downloader secrets on disk while keeping them usable in memory', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const cipher = makeFakeCipher(true);
    const store = new ConfigStore(file, 'C:\\DL', cipher);

    await store.update({
      external: {
        aria2: [
          {
            id: 'a1',
            name: 'A1',
            rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
            secret: 'aria2-secret-token',
            dir: '',
            isDefault: true
          }
        ],
        bitcomet: { password: 'bitcomet-secret-pass' },
        abdm: { apiKey: 'abdm-secret-key' }
      }
    });
    await store.flush();

    expect(store.get().external.aria2[0].secret).toBe('aria2-secret-token');
    expect(store.get().external.bitcomet.password).toBe('bitcomet-secret-pass');
    expect(store.get().external.abdm.apiKey).toBe('abdm-secret-key');

    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).not.toContain('aria2-secret-token');
    expect(rawDisk).not.toContain('bitcomet-secret-pass');
    expect(rawDisk).not.toContain('abdm-secret-key');
    expect(rawDisk).toContain('"enc:');

    const reloaded = new ConfigStore(file, 'C:\\DL', cipher);
    expect(reloaded.get().external.aria2[0].secret).toBe('aria2-secret-token');
    expect(reloaded.get().external.bitcomet.password).toBe('bitcomet-secret-pass');
    expect(reloaded.get().external.abdm.apiKey).toBe('abdm-secret-key');
  });

  it('reads legacy plaintext secrets and migrates them to encrypted storage without losing settings', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    writeFileSync(
      file,
      JSON.stringify({
        theme: 'dark',
        defaultThreads: 12,
        external: {
          aria2: [
            {
              id: 'a1',
              name: 'A1',
              rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
              secret: 'legacy-aria2-secret',
              dir: '',
              isDefault: true
            }
          ],
          bitcomet: {
            rpcUrl: 'http://127.0.0.1:8080/panel/task_add_httpftp_result',
            username: 'admin',
            password: 'legacy-bitcomet-pass',
            dir: ''
          },
          abdm: {
            rpcUrl: 'http://127.0.0.1:15151',
            apiKey: 'legacy-abdm-key',
            dir: ''
          }
        }
      }),
      'utf8'
    );

    const cipher = makeFakeCipher(true);
    const store = new ConfigStore(file, 'C:\\DL', cipher);
    expect(store.get().theme).toBe('dark');
    expect(store.get().defaultThreads).toBe(12);
    expect(store.get().external.aria2[0].secret).toBe('legacy-aria2-secret');
    expect(store.get().external.bitcomet.password).toBe('legacy-bitcomet-pass');
    expect(store.get().external.abdm.apiKey).toBe('legacy-abdm-key');

    await store.flush();
    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).not.toContain('legacy-aria2-secret');
    expect(rawDisk).not.toContain('legacy-bitcomet-pass');
    expect(rawDisk).not.toContain('legacy-abdm-key');
    expect(rawDisk).toContain('"enc:');

    const reloaded = new ConfigStore(file, 'C:\\DL', cipher);
    expect(reloaded.get().theme).toBe('dark');
    expect(reloaded.get().defaultThreads).toBe(12);
    expect(reloaded.get().external.aria2[0].secret).toBe('legacy-aria2-secret');
    expect(reloaded.get().external.bitcomet.password).toBe('legacy-bitcomet-pass');
    expect(reloaded.get().external.abdm.apiKey).toBe('legacy-abdm-key');
  });

  it('warns once with a de-identified message and uses plain: fallback when encryption is unavailable', async () => {
    resetSecretFallbackWarnings();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const dir = makeTempDir();
      const file = join(dir, 'config.json');
      const store = new ConfigStore(file, 'C:\\DL', makeFakeCipher(false));

      await store.update({ external: { abdm: { apiKey: 'fallback-abdm-key' } } });
      await store.update({ external: { bitcomet: { password: 'fallback-bc-pass' } } });
      await store.flush();

      const rawDisk = readFileSync(file, 'utf8');
      expect(rawDisk).toContain('"plain:');
      expect(rawDisk).not.toContain('fallback-abdm-key');
      expect(rawDisk).not.toContain('fallback-bc-pass');

      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('config.json');
      expect(message).not.toContain('fallback-abdm-key');
      expect(message).not.toContain('fallback-bc-pass');

      const reloaded = new ConfigStore(file, 'C:\\DL', makeFakeCipher(false));
      expect(reloaded.get().external.abdm.apiKey).toBe('fallback-abdm-key');
      expect(reloaded.get().external.bitcomet.password).toBe('fallback-bc-pass');
    } finally {
      warn.mockRestore();
      resetSecretFallbackWarnings();
    }
  });

  it('preserves unreadable ciphertext across unrelated updates when encryption is unavailable', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const writer = new ConfigStore(file, 'C:\\DL', makeFakeCipher(true));
    await writer.update({ external: { abdm: { apiKey: 'secret-abdm-key' } } });
    await writer.flush();
    const before = JSON.parse(readFileSync(file, 'utf8')) as {
      external: { abdm: { apiKey: string } };
    };
    expect(before.external.abdm.apiKey.startsWith('enc:')).toBe(true);

    const locked = new ConfigStore(file, 'C:\\DL', makeFakeCipher(false));
    expect(locked.get().external.abdm.apiKey).toBe('');
    await locked.update({ theme: 'dark' });
    await locked.flush();

    const after = JSON.parse(readFileSync(file, 'utf8')) as {
      theme: string;
      external: { abdm: { apiKey: string } };
    };
    expect(after.theme).toBe('dark');
    expect(after.external.abdm.apiKey).toBe(before.external.abdm.apiKey);

    // Explicitly supplying the secret field replaces the preserved ciphertext.
    await locked.update({ external: { abdm: { apiKey: 'replacement-key' } } });
    await locked.flush();
    const reloaded = new ConfigStore(file, 'C:\\DL', makeFakeCipher(true));
    expect(reloaded.get().external.abdm.apiKey).toBe('replacement-key');
  });

  it('keeps portable backup exports secret-free and imports preserve local encrypted secrets', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const cipher = makeFakeCipher(true);
    const store = new ConfigStore(file, 'C:\\DL', cipher);
    await store.update({
      theme: 'dark',
      external: {
        aria2: [
          {
            id: 'a1',
            name: 'A1',
            rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
            secret: 'aria2-secret-token',
            dir: '',
            isDefault: true
          }
        ],
        bitcomet: { password: 'bitcomet-secret-pass' },
        abdm: { apiKey: 'abdm-secret-key' }
      }
    });
    await store.flush();

    const backup = buildPortableBackup({
      appVersion: '2.0.0',
      config: store.get(),
      webdavMounts: [],
      ledgerItems: []
    });
    const serialized = JSON.stringify(backup);
    expect(serialized).not.toContain('aria2-secret-token');
    expect(serialized).not.toContain('bitcomet-secret-pass');
    expect(serialized).not.toContain('abdm-secret-key');
    expect(serialized).not.toContain('enc:');
    expect(backup.config.external?.aria2?.[0].secret).toBe('');
    expect(backup.config.external?.bitcomet?.password).toBe('');
    expect(backup.config.external?.abdm?.apiKey).toBe('');

    const merged = mergeImportedConfig(
      store.get(),
      {
        theme: 'light',
        external: {
          aria2: [
            {
              id: 'a1',
              name: 'A1',
              rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
              secret: '',
              dir: '',
              isDefault: true
            }
          ],
          bitcomet: {
            rpcUrl: 'http://127.0.0.1:8080/panel/task_add_httpftp_result',
            username: 'admin',
            password: '',
            dir: ''
          },
          abdm: { rpcUrl: 'http://127.0.0.1:15151', apiKey: '', dir: '' }
        }
      },
      { dirExists: () => false }
    );
    expect(merged.external?.aria2?.[0].secret).toBe('aria2-secret-token');
    expect(merged.external?.bitcomet?.password).toBe('bitcomet-secret-pass');
    expect(merged.external?.abdm?.apiKey).toBe('abdm-secret-key');

    await store.update(merged);
    await store.flush();
    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).not.toContain('aria2-secret-token');
    expect(rawDisk).not.toContain('bitcomet-secret-pass');
    expect(rawDisk).not.toContain('abdm-secret-key');
    const reloaded = new ConfigStore(file, 'C:\\DL', cipher);
    expect(reloaded.get().external.aria2[0].secret).toBe('aria2-secret-token');
    expect(reloaded.get().external.bitcomet.password).toBe('bitcomet-secret-pass');
    expect(reloaded.get().external.abdm.apiKey).toBe('abdm-secret-key');
  });

  it('preserves encrypted secrets when a secret-free backup import runs while encryption is unavailable', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const cipher = makeFakeCipher(true);
    await seedEncryptedConfig(file, cipher);
    const before = readDiskConfig(file);
    expect(before.external.aria2[0].secret.startsWith('enc:')).toBe(true);
    expect(before.external.bitcomet.password.startsWith('enc:')).toBe(true);
    expect(before.external.abdm.apiKey.startsWith('enc:')).toBe(true);

    const locked = new ConfigStore(file, 'C:\\DL', makeFakeCipher(false));
    expect(locked.get().external.aria2[0].secret).toBe('');
    expect(locked.get().external.bitcomet.password).toBe('');
    expect(locked.get().external.abdm.apiKey).toBe('');

    const imported = mergeImportedConfig(
      locked.get(),
      {
        external: {
          aria2: [
            {
              id: 'a1',
              name: 'A1',
              rpcUrl: ARIA2_URL,
              secret: '',
              dir: '',
              isDefault: true
            }
          ],
          bitcomet: {
            rpcUrl: BITCOMET_URL,
            username: 'admin',
            password: '',
            dir: ''
          },
          abdm: { rpcUrl: ABDM_URL, apiKey: '', dir: '' }
        }
      },
      { dirExists: () => false }
    );
    await locked.update(imported);
    await locked.flush();

    const after = readDiskConfig(file);
    expect(after.external.aria2[0].secret).toBe(before.external.aria2[0].secret);
    expect(after.external.bitcomet.password).toBe(before.external.bitcomet.password);
    expect(after.external.abdm.apiKey).toBe(before.external.abdm.apiKey);

    const unlocked = new ConfigStore(file, 'C:\\DL', cipher);
    expect(unlocked.get().external.aria2[0].secret).toBe('aria2-locked-secret');
    expect(unlocked.get().external.bitcomet.password).toBe('bitcomet-locked-secret');
    expect(unlocked.get().external.abdm.apiKey).toBe('abdm-locked-secret');
  });

  it('preserves encrypted secrets across non-secret external edits with empty secret fields while locked', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const cipher = makeFakeCipher(true);
    await seedEncryptedConfig(file, cipher);
    const before = readDiskConfig(file);

    const locked = new ConfigStore(file, 'C:\\DL', makeFakeCipher(false));
    await locked.update({
      external: {
        aria2: [
          {
            id: 'a1',
            name: 'Renamed A1',
            rpcUrl: ARIA2_URL,
            secret: '',
            dir: 'D:\\aria2',
            isDefault: true
          }
        ],
        bitcomet: {
          rpcUrl: BITCOMET_URL,
          username: 'new-user',
          password: '',
          dir: 'D:\\bitcomet'
        },
        abdm: { rpcUrl: ABDM_URL, apiKey: '', dir: 'D:\\abdm' }
      }
    });
    await locked.flush();

    const after = readDiskConfig(file);
    expect(after.external.aria2[0].name).toBe('Renamed A1');
    expect(after.external.aria2[0].dir).toBe('D:\\aria2');
    expect(after.external.aria2[0].secret).toBe(before.external.aria2[0].secret);
    expect(after.external.bitcomet.username).toBe('new-user');
    expect(after.external.bitcomet.dir).toBe('D:\\bitcomet');
    expect(after.external.bitcomet.password).toBe(before.external.bitcomet.password);
    expect(after.external.abdm.dir).toBe('D:\\abdm');
    expect(after.external.abdm.apiKey).toBe(before.external.abdm.apiKey);
  });

  it('releases old ciphertext when an endpoint changes or a new non-empty secret is supplied while locked', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const cipher = makeFakeCipher(true);
    await seedEncryptedConfig(file, cipher);
    const before = readDiskConfig(file);

    const locked = new ConfigStore(file, 'C:\\DL', makeFakeCipher(false));
    await locked.update({
      external: {
        aria2: [
          {
            id: 'a1',
            name: 'A1',
            rpcUrl: 'http://127.0.0.1:6900/jsonrpc',
            secret: '',
            dir: '',
            isDefault: true
          }
        ]
      }
    });
    await locked.flush();
    let disk = readDiskConfig(file);
    expect(disk.external.aria2[0].rpcUrl).toBe('http://127.0.0.1:6900/jsonrpc');
    expect(disk.external.aria2[0].secret).toBe('');
    expect(JSON.stringify(disk)).not.toContain(before.external.aria2[0].secret);

    await locked.update({
      external: {
        bitcomet: {
          rpcUrl: BITCOMET_URL,
          username: 'admin',
          password: 'fresh-bitcomet-password',
          dir: ''
        }
      }
    });
    await locked.flush();
    disk = readDiskConfig(file);
    expect(disk.external.bitcomet.password).not.toBe(before.external.bitcomet.password);
    expect(disk.external.bitcomet.password.startsWith('plain:')).toBe(true);
    expect(JSON.stringify(disk)).not.toContain(before.external.bitcomet.password);

    await locked.update({
      external: { abdm: { rpcUrl: 'http://127.0.0.1:15152', apiKey: '', dir: '' } }
    });
    await locked.flush();
    disk = readDiskConfig(file);
    expect(disk.external.abdm.rpcUrl).toBe('http://127.0.0.1:15152');
    expect(disk.external.abdm.apiKey).toBe('');
    expect(JSON.stringify(disk)).not.toContain(before.external.abdm.apiKey);

    const unlocked = new ConfigStore(file, 'C:\\DL', cipher);
    expect(unlocked.get().external.aria2[0].secret).toBe('');
    expect(unlocked.get().external.bitcomet.password).toBe('fresh-bitcomet-password');
    expect(unlocked.get().external.abdm.apiKey).toBe('');
  });

  it('aligns Aria2 ciphertext by id + endpoint across invalid entries, reorder, deletion and new nodes while locked', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const cipher = makeFakeCipher(true);
    const e1 = 'http://127.0.0.1:6801/jsonrpc';
    const e2 = 'http://127.0.0.1:6802/jsonrpc';
    const e3 = 'http://127.0.0.1:6803/jsonrpc';
    const e4 = 'http://127.0.0.1:6804/jsonrpc';
    const writer = new ConfigStore(file, 'C:\\DL', cipher);
    await writer.update({
      external: {
        aria2: [
          { id: 'a1', name: 'A1', rpcUrl: e1, secret: 'aria2-secret-one', dir: '', isDefault: true },
          { id: 'a2', name: 'A2', rpcUrl: e2, secret: 'aria2-secret-two', dir: '', isDefault: false },
          { id: 'a3', name: 'A3', rpcUrl: e3, secret: 'aria2-secret-three', dir: '', isDefault: false }
        ]
      }
    });
    await writer.flush();
    const before = readDiskConfig(file);
    const beforeByNode = new Map(
      before.external.aria2.map((node) => [node.id, node.secret] as const)
    );
    expect(new Set(beforeByNode.values()).size).toBe(3);

    // Invalid entries before valid nodes must not shift the identity mapping.
    const corrupted = JSON.parse(readFileSync(file, 'utf8')) as {
      external: { aria2: unknown[] };
    };
    corrupted.external.aria2 = [null, 'garbage', ...before.external.aria2];
    writeFileSync(file, JSON.stringify(corrupted), 'utf8');

    const locked = new ConfigStore(file, 'C:\\DL', makeFakeCipher(false));
    await locked.update({ theme: 'dark' });
    await locked.flush();
    let disk = readDiskConfig(file);
    expect(disk.external.aria2.map((node) => node.id)).toEqual(['a1', 'a2', 'a3']);
    for (const node of disk.external.aria2) {
      expect(node.secret).toBe(beforeByNode.get(node.id));
    }

    const [diskA1, diskA2, diskA3] = disk.external.aria2;
    await locked.update({
      external: {
        aria2: [
          { ...diskA3, secret: '' },
          { ...diskA1, secret: '' },
          { ...diskA2, secret: '' }
        ]
      }
    });
    await locked.flush();
    disk = readDiskConfig(file);
    expect(disk.external.aria2.map((node) => node.id)).toEqual(['a3', 'a1', 'a2']);
    expect(disk.external.aria2[0].secret).toBe(beforeByNode.get('a3'));
    expect(disk.external.aria2[1].secret).toBe(beforeByNode.get('a1'));
    expect(disk.external.aria2[2].secret).toBe(beforeByNode.get('a2'));

    await locked.update({
      external: {
        aria2: [
          { ...disk.external.aria2[1], secret: '' },
          { ...disk.external.aria2[2], secret: '' }
        ]
      }
    });
    await locked.flush();
    disk = readDiskConfig(file);
    expect(disk.external.aria2.map((node) => node.id)).toEqual(['a1', 'a2']);
    expect(readFileSync(file, 'utf8')).not.toContain(beforeByNode.get('a3'));

    await locked.update({
      external: {
        aria2: [
          { id: 'a4', name: 'A4', rpcUrl: e4, secret: '', dir: '', isDefault: true },
          { ...disk.external.aria2[0], secret: '' },
          { ...disk.external.aria2[1], secret: '' }
        ]
      }
    });
    await locked.flush();
    disk = readDiskConfig(file);
    expect(disk.external.aria2.map((node) => node.id)).toEqual(['a4', 'a1', 'a2']);
    expect(disk.external.aria2[0].secret).toBe('');
    expect(disk.external.aria2[1].secret).toBe(beforeByNode.get('a1'));
    expect(disk.external.aria2[2].secret).toBe(beforeByNode.get('a2'));
    expect(readFileSync(file, 'utf8')).not.toContain(beforeByNode.get('a3'));

    const unlocked = new ConfigStore(file, 'C:\\DL', cipher);
    expect(unlocked.get().external.aria2.map((node) => [node.id, node.secret])).toEqual([
      ['a4', ''],
      ['a1', 'aria2-secret-one'],
      ['a2', 'aria2-secret-two']
    ]);
  });

  it('upgrades legacy plain: fallback secrets to enc: on load when encryption becomes available', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'config.json');
    const plain = (value: string): string =>
      `plain:${Buffer.from(value, 'utf8').toString('base64')}`;
    writeFileSync(
      file,
      JSON.stringify({
        external: {
          aria2: [
            {
              id: 'a1',
              name: 'A1',
              rpcUrl: ARIA2_URL,
              secret: plain('legacy-fallback-aria2'),
              dir: '',
              isDefault: true
            }
          ],
          bitcomet: {
            rpcUrl: BITCOMET_URL,
            username: 'admin',
            password: plain('legacy-fallback-bitcomet'),
            dir: ''
          },
          abdm: { rpcUrl: ABDM_URL, apiKey: plain('legacy-fallback-abdm'), dir: '' }
        }
      }),
      'utf8'
    );

    const cipher = makeFakeCipher(true);
    const store = new ConfigStore(file, 'C:\\DL', cipher);
    expect(store.get().external.aria2[0].secret).toBe('legacy-fallback-aria2');
    expect(store.get().external.bitcomet.password).toBe('legacy-fallback-bitcomet');
    expect(store.get().external.abdm.apiKey).toBe('legacy-fallback-abdm');
    await store.flush();

    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('plain:');
    const disk = readDiskConfig(file);
    expect(disk.external.aria2[0].secret.startsWith('enc:')).toBe(true);
    expect(disk.external.bitcomet.password.startsWith('enc:')).toBe(true);
    expect(disk.external.abdm.apiKey.startsWith('enc:')).toBe(true);

    const reloaded = new ConfigStore(file, 'C:\\DL', cipher);
    expect(reloaded.get().external.aria2[0].secret).toBe('legacy-fallback-aria2');
    expect(reloaded.get().external.bitcomet.password).toBe('legacy-fallback-bitcomet');
    expect(reloaded.get().external.abdm.apiKey).toBe('legacy-fallback-abdm');
  });
});
