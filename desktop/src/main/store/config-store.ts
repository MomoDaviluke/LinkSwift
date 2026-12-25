import { clamp, MAX_DOWNLOAD_THREADS } from '../../shared/format';
import { isHttpUrl, PANS } from '../../shared/pans';
import type {
  AbdmConfig,
  AppConfig,
  AppConfigPatch,
  Aria2ServerConfig,
  BitCometConfig,
  CustomSiteEntry,
  IdmConfig,
  PanId,
  StartupViewMode,
  ThemeMode
} from '../../shared/types';
import { AtomicJsonWriter, readJsonSafe } from './atomic-json';
import {
  SecretCodec,
  SECRET_PLAIN_PREFIX,
  createFallbackCipher,
  isEncodedSecret,
  type SecretCipher
} from './secret-codec';

const ALL_PAN_IDS: readonly PanId[] = PANS.map((pan) => pan.id);
const VALID_PAN_IDS = new Set<PanId>(ALL_PAN_IDS);
const MAX_CUSTOM_SITES = 12;
const MAX_CUSTOM_SITE_URL_LENGTH = 2048;
const MAX_CUSTOM_SITE_NAME_LENGTH = 40;
const MAX_CUSTOM_SITE_ID_LENGTH = 64;
export const DEFAULT_FOCUS_SPEED_LIMIT_BPS = 2 * 1024 * 1024;
export const MIN_FOCUS_SPEED_LIMIT_BPS = 64 * 1024;
export const MAX_FOCUS_SPEED_LIMIT_BPS = 1024 * 1024 * 1024;

export function resolveEffectiveSpeedLimitBps(
  config: Pick<AppConfig, 'speedLimitBps' | 'focusModeEnabled' | 'focusModeSpeedLimitBps'>
): number {
  if (config.focusModeEnabled) {
    return clamp(
      Math.floor(config.focusModeSpeedLimitBps),
      MIN_FOCUS_SPEED_LIMIT_BPS,
      MAX_FOCUS_SPEED_LIMIT_BPS
    );
  }
  return Number.isFinite(config.speedLimitBps) && config.speedLimitBps >= 0
    ? Math.floor(config.speedLimitBps)
    : 0;
}
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const HAS_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/;
const ARIA2_UNREADABLE_PREFIX = 'aria2:';
const BITCOMET_UNREADABLE_PREFIX = 'bitcomet:';
const ABDM_UNREADABLE_PREFIX = 'abdm:';

function normalizeEndpointOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function normalizeEndpointKey(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const path = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.origin.toLowerCase()}${path}`;
  } catch {
    return null;
  }
}

function aria2UnreadableKey(id: string, rpcUrl: string): string {
  return `${ARIA2_UNREADABLE_PREFIX}${id}|${normalizeEndpointKey(rpcUrl) ?? rpcUrl}`;
}

function bitcometUnreadableKey(rpcUrl: string): string {
  return `${BITCOMET_UNREADABLE_PREFIX}${normalizeEndpointOrigin(rpcUrl) ?? rpcUrl}`;
}

function abdmUnreadableKey(rpcUrl: string): string {
  return `${ABDM_UNREADABLE_PREFIX}${normalizeEndpointOrigin(rpcUrl) ?? rpcUrl}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'light' || value === 'dark' || value === 'system';
}

function isStartupViewMode(value: unknown): value is StartupViewMode {
  return value === 'hub' || value === 'downloads' || value === 'last-pan';
}

function isPanId(value: unknown): value is PanId {
  return typeof value === 'string' && VALID_PAN_IDS.has(value as PanId);
}

function sanitizeShortText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(CONTROL_CHARS_RE, '').trim().slice(0, maxLen);
}

function normalizePanOrder(raw: unknown, fallback: PanId[]): PanId[] {
  const source = Array.isArray(raw) ? raw : fallback;
  const seen = new Set<PanId>();
  const ordered: PanId[] = [];

  for (const item of source) {
    if (isPanId(item) && !seen.has(item)) {
      seen.add(item);
      ordered.push(item);
    }
  }

  for (const panId of ALL_PAN_IDS) {
    if (!seen.has(panId)) {
      seen.add(panId);
      ordered.push(panId);
    }
  }

  return ordered;
}

function normalizeHiddenPans(raw: unknown, fallback: PanId[]): PanId[] {
  if (!Array.isArray(raw)) {
    return [...fallback];
  }

  const seen = new Set<PanId>();
  const hidden: PanId[] = [];
  for (const item of raw) {
    if (isPanId(item) && !seen.has(item)) {
      seen.add(item);
      hidden.push(item);
    }
  }
  return hidden;
}

function normalizeCustomSites(raw: unknown, fallback: CustomSiteEntry[]): CustomSiteEntry[] {
  if (!Array.isArray(raw)) {
    return structuredClone(fallback);
  }

  const normalized: CustomSiteEntry[] = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < raw.length && normalized.length < MAX_CUSTOM_SITES; i++) {
    const item = raw[i];
    if (!isRecord(item)) continue;

    if (typeof item.url !== 'string') continue;
    const rawUrl = item.url.trim();
    if (!rawUrl || rawUrl.length > MAX_CUSTOM_SITE_URL_LENGTH || HAS_CONTROL_CHARS_RE.test(rawUrl)) {
      continue;
    }
    if (!isHttpUrl(rawUrl)) continue;

    let hostname = '';
    try {
      const parsed = new URL(rawUrl);
      if (parsed.username || parsed.password) continue;
      hostname = parsed.hostname;
    } catch {
      continue;
    }

    const baseId = sanitizeShortText(item.id, MAX_CUSTOM_SITE_ID_LENGTH) || `site-${normalized.length + 1}`;
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId.slice(0, MAX_CUSTOM_SITE_ID_LENGTH - 4)}-${suffix++}`;
    }
    usedIds.add(id);

    const name =
      sanitizeShortText(item.name, MAX_CUSTOM_SITE_NAME_LENGTH) ||
      sanitizeShortText(hostname, MAX_CUSTOM_SITE_NAME_LENGTH) ||
      `站点 ${normalized.length + 1}`;

    const rawAccent = typeof item.accentColor === 'string' ? item.accentColor.trim() : '';
    const accentColor = HEX_COLOR_RE.test(rawAccent) ? rawAccent : undefined;

    normalized.push(
      accentColor ? { id, name, url: rawUrl, accentColor } : { id, name, url: rawUrl }
    );
  }

  return normalized;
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

  const focusModeEnabled =
    typeof raw.focusModeEnabled === 'boolean' ? raw.focusModeEnabled : base.focusModeEnabled;

  const focusModeSpeedLimitBps =
    typeof raw.focusModeSpeedLimitBps === 'number' && Number.isFinite(raw.focusModeSpeedLimitBps)
      ? clamp(
          Math.floor(raw.focusModeSpeedLimitBps),
          MIN_FOCUS_SPEED_LIMIT_BPS,
          MAX_FOCUS_SPEED_LIMIT_BPS
        )
      : base.focusModeSpeedLimitBps;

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

  const startupView = isStartupViewMode(raw.startupView) ? raw.startupView : base.startupView;
  const panOrder = normalizePanOrder(raw.panOrder, base.panOrder);
  const hiddenPans = normalizeHiddenPans(raw.hiddenPans, base.hiddenPans);
  const customSites = normalizeCustomSites(raw.customSites, base.customSites);
  const viewIdleTimeoutMinutes =
    typeof raw.viewIdleTimeoutMinutes === 'number' && Number.isFinite(raw.viewIdleTimeoutMinutes)
      ? clamp(Math.round(raw.viewIdleTimeoutMinutes), 0, 60)
      : base.viewIdleTimeoutMinutes;
  const hibernateOnTray =
    typeof raw.hibernateOnTray === 'boolean' ? raw.hibernateOnTray : base.hibernateOnTray;
  const archiveByPan =
    typeof raw.archiveByPan === 'boolean' ? raw.archiveByPan : base.archiveByPan;
  const clipboardWatch =
    typeof raw.clipboardWatch === 'boolean' ? raw.clipboardWatch : base.clipboardWatch;
  const notifyOnComplete =
    typeof raw.notifyOnComplete === 'boolean' ? raw.notifyOnComplete : base.notifyOnComplete;

  const rawExternal = isRecord(raw.external) ? raw.external : {};

  return {
    downloadDir,
    defaultThreads,
    maxConcurrentTasks,
    speedLimitBps,
    focusModeEnabled,
    focusModeSpeedLimitBps,
    theme,
    downloadDensity: raw.downloadDensity === 'standard' || raw.downloadDensity === 'compact'
      ? raw.downloadDensity : base.downloadDensity,
    minimizeToTray,
    autoInterceptScriptDownload,
    adaptiveConcurrency,
    startupView,
    panOrder,
    hiddenPans,
    customSites,
    viewIdleTimeoutMinutes,
    hibernateOnTray,
    archiveByPan,
    clipboardWatch,
    notifyOnComplete,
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
    panOrder: [...ALL_PAN_IDS],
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
  };
}

export class ConfigStore {
  private readonly writer: AtomicJsonWriter;
  private readonly codec: SecretCodec;
  // Ciphertext that could not be decrypted right now (OS keyring unavailable / corrupt).
  // Preserved verbatim on write so unrelated config updates never wipe stored secrets.
  private readonly unreadableSecrets = new Map<string, string>();
  private config: AppConfig;

  constructor(filePath: string, defaultDownloadDir: string, cipher?: SecretCipher) {
    this.writer = new AtomicJsonWriter(filePath);
    this.codec = new SecretCodec(cipher ?? createFallbackCipher(), 'config.json');
    const defaults = createDefaultConfig(defaultDownloadDir);
    const loaded = readJsonSafe<unknown>(filePath, defaults);
    this.config = normalizeConfig(loaded, defaults);
    if (this.decodeSecretsInPlace()) {
      void this.writer.scheduleWrite(() => this.snapshotForPersist()).catch(() => undefined);
    }
  }

  get(): AppConfig {
    return structuredClone(this.config);
  }

  async update(patch: AppConfigPatch): Promise<AppConfig> {
    this.config = normalizeConfig(patch, this.config);
    // Rebuild the set of still-valid unreadable ciphertext slots from the normalized config:
    // - unchanged node id + endpoint (Aria2) or origin (BitComet/ABDM) keeps its ciphertext;
    // - removed nodes, changed endpoints, or newly supplied non-empty secrets release it;
    // - Aria2 identity never relies on raw array indexes, so invalid entries/reordering/
    //   delete-then-add cannot shift or resurrect someone else's ciphertext.
    this.pruneUnreadableSecrets();
    const snapshot = this.get();
    await this.writer.scheduleWrite(() => this.snapshotForPersist());
    return snapshot;
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }

  private decodeSecretsInPlace(): boolean {
    let needsMigration = false;

    const decodeStored = (stored: string, onUnreadable: (raw: string) => void): string => {
      if (stored.length === 0) return '';
      if (!isEncodedSecret(stored)) {
        // Legacy plaintext config: keep working as-is and rewrite encrypted on migration.
        needsMigration = true;
        return stored;
      }
      const decoded = this.codec.decode(stored);
      if (decoded === null) {
        onUnreadable(stored);
        return '';
      }
      if (stored.startsWith(SECRET_PLAIN_PREFIX) && this.codec.isEncryptionAvailable()) {
        // Previous degraded fallback can be upgraded to real encryption on this machine.
        needsMigration = true;
      }
      return decoded;
    };

    for (const node of this.config.external.aria2) {
      node.secret = decodeStored(node.secret, (raw) => {
        this.unreadableSecrets.set(aria2UnreadableKey(node.id, node.rpcUrl), raw);
      });
    }
    this.config.external.bitcomet.password = decodeStored(
      this.config.external.bitcomet.password,
      (raw) => {
        this.unreadableSecrets.set(
          bitcometUnreadableKey(this.config.external.bitcomet.rpcUrl),
          raw
        );
      }
    );
    this.config.external.abdm.apiKey = decodeStored(this.config.external.abdm.apiKey, (raw) => {
      this.unreadableSecrets.set(abdmUnreadableKey(this.config.external.abdm.rpcUrl), raw);
    });

    return needsMigration;
  }

  private pruneUnreadableSecrets(): void {
    const validKeys = new Set<string>();
    for (const node of this.config.external.aria2) {
      if (node.secret === '') {
        validKeys.add(aria2UnreadableKey(node.id, node.rpcUrl));
      }
    }
    if (this.config.external.bitcomet.password === '') {
      validKeys.add(bitcometUnreadableKey(this.config.external.bitcomet.rpcUrl));
    }
    if (this.config.external.abdm.apiKey === '') {
      validKeys.add(abdmUnreadableKey(this.config.external.abdm.rpcUrl));
    }
    for (const key of [...this.unreadableSecrets.keys()]) {
      if (!validKeys.has(key)) {
        this.unreadableSecrets.delete(key);
      }
    }
  }

  private encodeSecretField(
    container: Record<string, unknown>,
    field: string,
    overrideKey: string
  ): void {
    const value = container[field];
    if (typeof value !== 'string') return;
    if (value.length === 0) {
      const preserved = this.unreadableSecrets.get(overrideKey);
      if (preserved) {
        container[field] = preserved;
      }
      return;
    }
    container[field] = this.codec.encode(value);
  }

  private snapshotForPersist(): AppConfig {
    const snapshot = structuredClone(this.config);
    snapshot.external.aria2.forEach((node) => {
      this.encodeSecretField(
        node as unknown as Record<string, unknown>,
        'secret',
        aria2UnreadableKey(node.id, node.rpcUrl)
      );
    });
    this.encodeSecretField(
      snapshot.external.bitcomet as unknown as Record<string, unknown>,
      'password',
      bitcometUnreadableKey(snapshot.external.bitcomet.rpcUrl)
    );
    this.encodeSecretField(
      snapshot.external.abdm as unknown as Record<string, unknown>,
      'apiKey',
      abdmUnreadableKey(snapshot.external.abdm.rpcUrl)
    );
    return snapshot;
  }
}
