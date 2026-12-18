import { clamp, MAX_DOWNLOAD_THREADS } from '../../shared/format';
import type {
  AbdmConfig,
  AppConfig,
  AppConfigPatch,
  Aria2ServerConfig,
  BitCometConfig,
  IdmConfig,
  ThemeMode
} from '../../shared/types';
import { AtomicJsonWriter, readJsonSafe } from './atomic-json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'light' || value === 'dark' || value === 'system';
}

function normalizeAria2List(raw: unknown, fallback: Aria2ServerConfig[]): Aria2ServerConfig[] {
  if (!Array.isArray(raw)) {
    return structuredClone(fallback);
  }

  const normalized: Aria2ServerConfig[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isRecord(item)) continue;
    const rawId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `aria2-${i + 1}`;
    const rawName =
      typeof item.name === 'string' && item.name.trim() ? item.name.trim() : `Aria2 ${i + 1}`;
    normalized.push({
      id: rawId,
      name: rawName,
      rpcUrl: pickString(item.rpcUrl, ''),
      secret: pickString(item.secret, ''),
      dir: pickString(item.dir, ''),
      isDefault: item.isDefault === true
    });
  }

  if (normalized.length > 0) {
    const firstDefault = normalized.findIndex((item) => item.isDefault);
    const activeIndex = firstDefault === -1 ? 0 : firstDefault;
    for (let i = 0; i < normalized.length; i++) {
      normalized[i].isDefault = i === activeIndex;
    }
  }

  return normalized;
}

function normalizeBitComet(raw: unknown, fallback: BitCometConfig): BitCometConfig {
  if (!isRecord(raw)) return { ...fallback };
  return {
    rpcUrl: pickString(raw.rpcUrl, fallback.rpcUrl),
    username: pickString(raw.username, fallback.username),
    password: pickString(raw.password, fallback.password),
    dir: pickString(raw.dir, fallback.dir)
  };
}

function normalizeAbdm(raw: unknown, fallback: AbdmConfig): AbdmConfig {
  if (!isRecord(raw)) return { ...fallback };
  return {
    rpcUrl: pickString(raw.rpcUrl, fallback.rpcUrl),
    apiKey: pickString(raw.apiKey, fallback.apiKey),
    dir: pickString(raw.dir, fallback.dir)
  };
}

function normalizeIdm(raw: unknown, fallback: IdmConfig): IdmConfig {
  if (!isRecord(raw)) return { ...fallback };
  return {
    exePath: pickString(raw.exePath, fallback.exePath),
    dir: pickString(raw.dir, fallback.dir)
  };
}

function normalizeConfig(raw: unknown, base: AppConfig): AppConfig {
  if (!isRecord(raw)) {
    return structuredClone(base);
  }

  const downloadDir =
    typeof raw.downloadDir === 'string' && raw.downloadDir.trim()
      ? raw.downloadDir
      : base.downloadDir;

  const defaultThreads =
    typeof raw.defaultThreads === 'number'
      ? clamp(Math.round(raw.defaultThreads), 1, MAX_DOWNLOAD_THREADS)
      : base.defaultThreads;

  const maxConcurrentTasks =
    typeof raw.maxConcurrentTasks === 'number'
      ? clamp(Math.round(raw.maxConcurrentTasks), 1, 5)
      : base.maxConcurrentTasks;

  const speedLimitBps =
    typeof raw.speedLimitBps === 'number'
      ? Number.isFinite(raw.speedLimitBps) && raw.speedLimitBps >= 0
        ? Math.floor(raw.speedLimitBps)
        : 0
      : base.speedLimitBps;

  const theme = isThemeMode(raw.theme) ? raw.theme : base.theme;
  const minimizeToTray =
    typeof raw.minimizeToTray === 'boolean' ? raw.minimizeToTray : base.minimizeToTray;
  const autoInterceptScriptDownload =
    typeof raw.autoInterceptScriptDownload === 'boolean'
      ? raw.autoInterceptScriptDownload
      : base.autoInterceptScriptDownload;
  const adaptiveConcurrency =
    typeof raw.adaptiveConcurrency === 'boolean'
      ? raw.adaptiveConcurrency
      : base.adaptiveConcurrency;

  const rawExternal = isRecord(raw.external) ? raw.external : {};

  return {
    downloadDir,
    defaultThreads,
    maxConcurrentTasks,
    speedLimitBps,
    theme,
    downloadDensity: raw.downloadDensity === 'standard' || raw.downloadDensity === 'compact'
      ? raw.downloadDensity : base.downloadDensity,
    minimizeToTray,
    autoInterceptScriptDownload,
    adaptiveConcurrency,
    external: {
      aria2: normalizeAria2List(rawExternal.aria2, base.external.aria2),
      bitcomet: normalizeBitComet(rawExternal.bitcomet, base.external.bitcomet),
      abdm: normalizeAbdm(rawExternal.abdm, base.external.abdm),
      idm: normalizeIdm(rawExternal.idm, base.external.idm)
    }
  };
}

export function createDefaultConfig(defaultDownloadDir: string): AppConfig {
  return {
    downloadDir: defaultDownloadDir,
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
  };
}

export class ConfigStore {
  private readonly writer: AtomicJsonWriter;
  private config: AppConfig;

  constructor(filePath: string, defaultDownloadDir: string) {
    this.writer = new AtomicJsonWriter(filePath);
    const defaults = createDefaultConfig(defaultDownloadDir);
    const loaded = readJsonSafe<unknown>(filePath, defaults);
    this.config = normalizeConfig(loaded, defaults);
  }

  get(): AppConfig {
    return structuredClone(this.config);
  }

  async update(patch: AppConfigPatch): Promise<AppConfig> {
    this.config = normalizeConfig(patch, this.config);
    const snapshot = this.get();
    await this.writer.scheduleWrite(() => this.config);
    return snapshot;
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }
}
