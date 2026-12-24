import { isAbsolute } from 'node:path';
import { scrubUrlSecrets, stripSensitiveQueryParams } from '../clipboard-watcher';
import type {
  AppConfig,
  AppConfigPatch,
  Aria2ServerConfig,
  ResourceLedgerItem,
  ResourceLedgerUpsertInput,
  WebDavMountInput,
  WebDavMountPublic
} from '../../shared/types';
import {
  MAX_WEBDAV_MOUNTS,
  normalizeWebDavBaseUrl,
  normalizeWebDavRootPath
} from './webdav-store';

export const BACKUP_SCHEMA_VERSION = 1;
export const MAX_BACKUP_FILE_BYTES = 4 * 1024 * 1024;
const MAX_LEDGER_IMPORT_ITEMS = 1000;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const UNC_OR_DEVICE_PATH_RE = /^[\\/]{2}/;

export class PortableBackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PortableBackupError';
  }
}

function isSafeAbsoluteLocalPath(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return false;
  if (UNC_OR_DEVICE_PATH_RE.test(trimmed)) return false;
  return isAbsolute(trimmed);
}

export interface PortableWebDavMountEntry {
  name: string;
  baseUrl: string;
  username: string;
  rootPath: string;
  accentColor?: string;
}

export interface PortableLedgerEntry {
  title: string;
  url: string;
  panId?: ResourceLedgerItem['panId'];
  extractCode?: string;
  sizeBytes?: number;
  status?: ResourceLedgerItem['status'];
  pinned: boolean;
  tags: string[];
}

export interface PortableBackupPayload {
  schemaVersion: 1;
  exportedAt: number;
  appVersion: string;
  config: AppConfigPatch;
  webdavMounts: PortableWebDavMountEntry[];
  ledger: PortableLedgerEntry[];
}

export interface WebDavImportPlan {
  updates: WebDavMountInput[];
  additions: WebDavMountInput[];
  skipped: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeExportUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  return scrubUrlSecrets(trimmed);
}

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

function makeMountKey(baseUrl: string, rootPath: string): string {
  return `${baseUrl.replace(/\/+$/, '')}|${rootPath}`;
}

/**
 * Build a strictly secret-free portable backup JSON payload.
 * Never includes Aria2 secret, BitComet password, ABDM apiKey, WebDAV password,
 * driver auth tokens, cookies, machine-local paths, or sensitive URL query params.
 */
export function buildPortableBackup(input: {
  appVersion: string;
  config: AppConfig;
  webdavMounts: WebDavMountPublic[];
  ledgerItems: ResourceLedgerItem[];
}): PortableBackupPayload {
  const cfg = input.config;

  const sanitizedConfig: AppConfigPatch = {
    downloadDir: cfg.downloadDir,
    defaultThreads: cfg.defaultThreads,
    maxConcurrentTasks: cfg.maxConcurrentTasks,
    speedLimitBps: cfg.speedLimitBps,
    focusModeEnabled: cfg.focusModeEnabled,
    focusModeSpeedLimitBps: cfg.focusModeSpeedLimitBps,
    theme: cfg.theme,
    downloadDensity: cfg.downloadDensity,
    minimizeToTray: cfg.minimizeToTray,
    autoInterceptScriptDownload: cfg.autoInterceptScriptDownload,
    adaptiveConcurrency: cfg.adaptiveConcurrency,
    startupView: cfg.startupView,
    panOrder: [...cfg.panOrder],
    hiddenPans: [...cfg.hiddenPans],
    customSites: cfg.customSites.map((s) => ({
      ...s,
      url: sanitizeExportUrl(s.url)
    })),
    viewIdleTimeoutMinutes: cfg.viewIdleTimeoutMinutes,
    hibernateOnTray: cfg.hibernateOnTray,
    archiveByPan: cfg.archiveByPan,
    clipboardWatch: cfg.clipboardWatch,
    notifyOnComplete: cfg.notifyOnComplete,
    external: {
      aria2: cfg.external.aria2.map((node) => ({
        id: node.id,
        name: node.name,
        rpcUrl: sanitizeExportUrl(node.rpcUrl),
        secret: '',
        dir: node.dir,
        isDefault: node.isDefault
      })),
      bitcomet: {
        rpcUrl: sanitizeExportUrl(cfg.external.bitcomet.rpcUrl),
        username: cfg.external.bitcomet.username,
        password: '',
        dir: cfg.external.bitcomet.dir
      },
      abdm: {
        rpcUrl: sanitizeExportUrl(cfg.external.abdm.rpcUrl),
        apiKey: '',
        dir: cfg.external.abdm.dir
      },
      idm: {
        // Never export machine-local executable paths
        exePath: '',
        dir: cfg.external.idm.dir
      }
    }
  };

  const sanitizedWebDav: PortableWebDavMountEntry[] = input.webdavMounts.map((mount) => ({
    name: mount.name,
    baseUrl: mount.baseUrl,
    username: mount.username,
    rootPath: mount.rootPath,
    ...(mount.accentColor ? { accentColor: mount.accentColor } : {})
  }));

  const sanitizedLedger: PortableLedgerEntry[] = [];
  for (const item of input.ledgerItems) {
    const cleanUrl = stripSensitiveQueryParams(item.url);
    if (!cleanUrl) continue;
    sanitizedLedger.push({
      title: item.title,
      url: cleanUrl,
      ...(item.panId ? { panId: item.panId } : {}),
      ...(item.extractCode ? { extractCode: item.extractCode } : {}),
      ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
      ...(item.status ? { status: item.status } : {}),
      pinned: item.pinned,
      tags: [...item.tags]
    });
  }

  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportedAt: Date.now(),
    appVersion: input.appVersion || '2.0.0',
    config: sanitizedConfig,
    webdavMounts: sanitizedWebDav,
    ledger: sanitizedLedger
  };
}

export function parsePortableBackup(rawText: string): PortableBackupPayload {
  if (typeof rawText !== 'string') {
    throw new PortableBackupError('备份文件内容格式无效');
  }
  if (Buffer.byteLength(rawText, 'utf8') > MAX_BACKUP_FILE_BYTES) {
    throw new PortableBackupError('备份文件体积过大（超过 4 MiB 上限）');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new PortableBackupError('备份文件不是有效的 JSON 格式');
  }

  if (!isPlainRecord(parsed)) {
    throw new PortableBackupError('备份文件根节点格式无效');
  }

  if (parsed.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    throw new PortableBackupError(`不支持的备份文件版本：${String(parsed.schemaVersion ?? '未知')}`);
  }

  const config = isPlainRecord(parsed.config) ? (parsed.config as AppConfigPatch) : {};

  const webdavMounts: PortableWebDavMountEntry[] = [];
  if (Array.isArray(parsed.webdavMounts)) {
    for (const item of parsed.webdavMounts) {
      if (webdavMounts.length >= MAX_WEBDAV_MOUNTS * 2) break;
      if (!isPlainRecord(item)) continue;
      if (typeof item.name !== 'string' || typeof item.baseUrl !== 'string') continue;
      webdavMounts.push({
        name: item.name,
        baseUrl: item.baseUrl,
        username: typeof item.username === 'string' ? item.username : '',
        rootPath: typeof item.rootPath === 'string' ? item.rootPath : '/',
        ...(typeof item.accentColor === 'string' ? { accentColor: item.accentColor } : {})
      });
    }
  }

  const ledger: PortableLedgerEntry[] = [];
  if (Array.isArray(parsed.ledger)) {
    for (const item of parsed.ledger) {
      if (ledger.length >= MAX_LEDGER_IMPORT_ITEMS) break;
      if (!isPlainRecord(item)) continue;
      if (typeof item.url !== 'string') continue;
      const cleanUrl = stripSensitiveQueryParams(item.url);
      if (!cleanUrl) continue;
      ledger.push({
        title: typeof item.title === 'string' ? item.title : '',
        url: cleanUrl,
        ...(typeof item.panId === 'string' ? { panId: item.panId as ResourceLedgerItem['panId'] } : {}),
        ...(typeof item.extractCode === 'string' ? { extractCode: item.extractCode } : {}),
        ...(typeof item.sizeBytes === 'number' ? { sizeBytes: item.sizeBytes } : {}),
        ...(typeof item.status === 'string'
          ? { status: item.status as ResourceLedgerItem['status'] }
          : {}),
        pinned: item.pinned === true,
        tags: Array.isArray(item.tags)
          ? item.tags.filter((t): t is string => typeof t === 'string')
          : []
      });
    }
  }

  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportedAt:
      typeof parsed.exportedAt === 'number' && Number.isFinite(parsed.exportedAt)
        ? parsed.exportedAt
        : Date.now(),
    appVersion: typeof parsed.appVersion === 'string' ? parsed.appVersion : '2.0.0',
    config,
    webdavMounts,
    ledger
  };
}

/**
 * Merge imported config over current config without leaking or clobbering local secrets:
 * - Local Aria2 secret is preserved ONLY when both `id` and normalized endpoint match.
 * - Local BitComet password and ABDM apiKey are preserved ONLY when endpoint origin matches.
 * - `downloadDir` is kept on current machine unless imported path actually exists locally.
 */
export function mergeImportedConfig(
  current: AppConfig,
  imported: AppConfigPatch,
  options: { dirExists: (targetPath: string) => boolean }
): AppConfigPatch {
  const patch: AppConfigPatch = {};

  if (
    isSafeAbsoluteLocalPath(imported.downloadDir) &&
    options.dirExists(imported.downloadDir.trim())
  ) {
    patch.downloadDir = imported.downloadDir.trim();
  } else {
    patch.downloadDir = current.downloadDir;
  }

  if (imported.defaultThreads !== undefined) patch.defaultThreads = imported.defaultThreads;
  if (imported.maxConcurrentTasks !== undefined) patch.maxConcurrentTasks = imported.maxConcurrentTasks;
  if (imported.speedLimitBps !== undefined) patch.speedLimitBps = imported.speedLimitBps;
  if (imported.focusModeEnabled !== undefined) patch.focusModeEnabled = imported.focusModeEnabled;
  if (imported.focusModeSpeedLimitBps !== undefined) {
    patch.focusModeSpeedLimitBps = imported.focusModeSpeedLimitBps;
  }
  if (imported.theme !== undefined) patch.theme = imported.theme;
  if (imported.downloadDensity !== undefined) patch.downloadDensity = imported.downloadDensity;
  if (imported.minimizeToTray !== undefined) patch.minimizeToTray = imported.minimizeToTray;
  if (imported.autoInterceptScriptDownload !== undefined) {
    patch.autoInterceptScriptDownload = imported.autoInterceptScriptDownload;
  }
  if (imported.adaptiveConcurrency !== undefined) {
    patch.adaptiveConcurrency = imported.adaptiveConcurrency;
  }
  if (imported.startupView !== undefined) patch.startupView = imported.startupView;
  if (imported.panOrder !== undefined) patch.panOrder = imported.panOrder;
  if (imported.hiddenPans !== undefined) patch.hiddenPans = imported.hiddenPans;
  if (Array.isArray(imported.customSites)) {
    patch.customSites = imported.customSites
      .filter((site) => isPlainRecord(site) && typeof site.url === 'string')
      .map((site) => ({
        ...site,
        url: sanitizeExportUrl(site.url)
      }));
  }
  if (imported.viewIdleTimeoutMinutes !== undefined) {
    patch.viewIdleTimeoutMinutes = imported.viewIdleTimeoutMinutes;
  }
  if (imported.hibernateOnTray !== undefined) patch.hibernateOnTray = imported.hibernateOnTray;
  if (imported.archiveByPan !== undefined) patch.archiveByPan = imported.archiveByPan;
  if (imported.clipboardWatch !== undefined) patch.clipboardWatch = imported.clipboardWatch;
  if (imported.notifyOnComplete !== undefined) patch.notifyOnComplete = imported.notifyOnComplete;

  if (isPlainRecord(imported.external)) {
    const extPatch: NonNullable<AppConfigPatch['external']> = {};

    if (Array.isArray(imported.external.aria2)) {
      const localAria2ById = new Map<string, Aria2ServerConfig>(
        current.external.aria2.map((node) => [node.id, node])
      );
      extPatch.aria2 = imported.external.aria2
        .filter((node) => isPlainRecord(node))
        .map((node, index) => {
          const id =
            typeof node.id === 'string' && node.id.trim() ? node.id.trim() : `aria2-${index + 1}`;
          const rpcUrl = typeof node.rpcUrl === 'string' ? sanitizeExportUrl(node.rpcUrl) : '';
          const existing = localAria2ById.get(id);
          const existingKey = existing ? normalizeEndpointKey(existing.rpcUrl) : null;
          const incomingKey = normalizeEndpointKey(rpcUrl);
          const preserveSecret =
            existing !== undefined && existingKey !== null && existingKey === incomingKey;

          return {
            id,
            name:
              typeof node.name === 'string' && node.name.trim()
                ? node.name.trim()
                : `Aria2 ${index + 1}`,
            rpcUrl,
            secret: preserveSecret ? existing.secret : '',
            dir: typeof node.dir === 'string' ? node.dir : '',
            isDefault: node.isDefault === true
          };
        });
    }

    if (isPlainRecord(imported.external.bitcomet)) {
      const bc = imported.external.bitcomet;
      const rpcUrl =
        typeof bc.rpcUrl === 'string'
          ? sanitizeExportUrl(bc.rpcUrl)
          : current.external.bitcomet.rpcUrl;
      const sameOrigin =
        normalizeEndpointOrigin(rpcUrl) !== null &&
        normalizeEndpointOrigin(rpcUrl) === normalizeEndpointOrigin(current.external.bitcomet.rpcUrl);
      extPatch.bitcomet = {
        rpcUrl,
        username: typeof bc.username === 'string' ? bc.username : current.external.bitcomet.username,
        password: sameOrigin ? current.external.bitcomet.password : '',
        dir: typeof bc.dir === 'string' ? bc.dir : current.external.bitcomet.dir
      };
    }

    if (isPlainRecord(imported.external.abdm)) {
      const abdm = imported.external.abdm;
      const rpcUrl =
        typeof abdm.rpcUrl === 'string'
          ? sanitizeExportUrl(abdm.rpcUrl)
          : current.external.abdm.rpcUrl;
      const sameOrigin =
        normalizeEndpointOrigin(rpcUrl) !== null &&
        normalizeEndpointOrigin(rpcUrl) === normalizeEndpointOrigin(current.external.abdm.rpcUrl);
      extPatch.abdm = {
        rpcUrl,
        apiKey: sameOrigin ? current.external.abdm.apiKey : '',
        dir: typeof abdm.dir === 'string' ? abdm.dir : current.external.abdm.dir
      };
    }

    if (isPlainRecord(imported.external.idm)) {
      const idm = imported.external.idm;
      // Never import executable paths from untrusted backup files (prevents arbitrary exec / SMB NTLM leak).
      extPatch.idm = {
        exePath: current.external.idm.exePath,
        dir:
          typeof idm.dir === 'string' && !CONTROL_CHARS_RE.test(idm.dir)
            ? idm.dir
            : current.external.idm.dir
      };
    }

    patch.external = extPatch;
  }

  return patch;
}

export function planWebDavImport(
  existingMounts: WebDavMountPublic[],
  importedMounts: PortableWebDavMountEntry[]
): WebDavImportPlan {
  const existingByKey = new Map<string, WebDavMountPublic>();
  for (const mount of existingMounts) {
    try {
      const base = normalizeWebDavBaseUrl(mount.baseUrl);
      const root = normalizeWebDavRootPath(mount.rootPath);
      existingByKey.set(makeMountKey(base, root), mount);
    } catch {
      // Ignore malformed existing entry
    }
  }

  const updates: WebDavMountInput[] = [];
  const additions: WebDavMountInput[] = [];
  const plannedKeys = new Set<string>();
  let skipped = 0;

  for (const raw of importedMounts) {
    try {
      const baseUrl = normalizeWebDavBaseUrl(raw.baseUrl);
      const rootPath = normalizeWebDavRootPath(raw.rootPath);
      const key = makeMountKey(baseUrl, rootPath);
      if (plannedKeys.has(key)) {
        skipped++;
        continue;
      }
      plannedKeys.add(key);

      const existing = existingByKey.get(key);
      if (existing) {
        updates.push({
          id: existing.id,
          name: raw.name,
          baseUrl,
          username: raw.username,
          rootPath,
          ...(raw.accentColor ? { accentColor: raw.accentColor } : {}),
          keepExistingPassword: true
        });
      } else if (existingMounts.length + additions.length < MAX_WEBDAV_MOUNTS) {
        additions.push({
          name: raw.name,
          baseUrl,
          username: raw.username,
          password: '',
          rootPath,
          ...(raw.accentColor ? { accentColor: raw.accentColor } : {})
        });
      } else {
        skipped++;
      }
    } catch {
      skipped++;
    }
  }

  return { updates, additions, skipped };
}

export function toLedgerUpsertInputs(
  entries: PortableLedgerEntry[]
): ResourceLedgerUpsertInput[] {
  return entries.map((entry) => ({
    ...(entry.title ? { title: entry.title } : {}),
    url: entry.url,
    ...(entry.panId ? { panId: entry.panId } : {}),
    ...(entry.extractCode ? { extractCode: entry.extractCode } : {}),
    ...(entry.sizeBytes !== undefined ? { sizeBytes: entry.sizeBytes } : {}),
    ...(entry.status ? { status: entry.status } : {}),
    pinned: entry.pinned,
    tags: entry.tags
  }));
}
