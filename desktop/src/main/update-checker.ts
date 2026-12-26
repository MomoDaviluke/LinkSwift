import type { UpdateCheckResult } from '../shared/types';

export const DEFAULT_UPDATE_API_URL =
  'https://api.github.com/repos/MomoDaviluke/LinkSwift/releases/latest';
export const UPDATE_CACHE_TTL_MS = 10 * 60 * 1000;
export const UPDATE_DEFAULT_TIMEOUT_MS = 10_000;

/** Only these GitHub-owned hosts may ever be opened from the update flow. */
export const ALLOWED_UPDATE_HOSTS: readonly string[] = [
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
];

const MAX_URL_LENGTH = 2048;
const MAX_RELEASE_NAME_LENGTH = 200;
const MAX_RELEASE_NOTES_LENGTH = 1200;
const MAX_RELEASE_NOTES_CHARS = 1300;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHARS_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const NOTES_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const SEMVER_RE =
  /^[vV]?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export interface UpdateFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  headers?: { get?(name: string): string | null } | Record<string, string | string[] | undefined>;
}

export type UpdateFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  }
) => Promise<UpdateFetchResponse>;

export interface UpdateCheckerOptions {
  currentVersion: string;
  fetchImpl?: UpdateFetch;
  apiUrl?: string;
  cacheTtlMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseSemVer(raw: unknown): ParsedSemVer | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const [major, minor, patch] = match[1].split('.').map((part) => Number(part));
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const prerelease = match[2] ? match[2].split('.') : [];
  return { major, minor, patch, prerelease };
}

export function normalizeVersionTag(raw: unknown): string | null {
  const parsed = parseSemVer(raw);
  if (!parsed) return null;
  const core = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.prerelease.length > 0 ? `${core}-${parsed.prerelease.join('.')}` : core;
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  // A normal version has higher precedence than a pre-release version.
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;

  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i++) {
    const left = a[i];
    const right = b[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;

    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const l = Number(left);
      const r = Number(right);
      if (l !== r) return l < r ? -1 : 1;
      continue;
    }
    if (leftNumeric !== rightNumeric) {
      // Numeric identifiers always have lower precedence than alphanumeric ones.
      return leftNumeric ? -1 : 1;
    }
    return left < right ? -1 : 1;
  }
  return 0;
}

/**
 * Strict SemVer 2.0.0 precedence comparison with optional `v` prefix.
 * Returns -1/0/1, or null when either input is not a valid SemVer string.
 */
export function compareVersions(
  left: string | null | undefined,
  right: string | null | undefined
): number | null {
  const a = parseSemVer(left);
  const b = parseSemVer(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

export function isNewerVersion(
  candidate: string | null | undefined,
  current: string | null | undefined
): boolean {
  const result = compareVersions(candidate, current);
  return result !== null && result > 0;
}

/**
 * Validates that a URL is safe to open for the update flow: HTTPS only, no
 * embedded credentials or control characters, and a GitHub-owned whitelist host.
 */
export function sanitizeUpdateUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_CHARS_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!ALLOWED_UPDATE_HOSTS.includes(host)) return null;
  return parsed.toString();
}

function sanitizeReleaseName(raw: unknown, fallback: string): string {
  if (typeof raw === 'string') {
    const cleaned = raw.replace(CONTROL_CHARS_GLOBAL_RE, ' ').trim();
    if (cleaned) {
      return cleaned.length > MAX_RELEASE_NAME_LENGTH
        ? `${cleaned.slice(0, MAX_RELEASE_NAME_LENGTH)}…`
        : cleaned;
    }
  }
  return fallback;
}

function sanitizeReleaseNotes(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(NOTES_CONTROL_CHARS_RE, '')
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length > MAX_RELEASE_NOTES_CHARS) {
    return `${cleaned.slice(0, MAX_RELEASE_NOTES_LENGTH)}…`;
  }
  return cleaned;
}

function pickSafeDownloadUrl(payload: Record<string, unknown>): string | undefined {
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  let fallback: string | undefined;
  for (const asset of assets) {
    if (!isPlainRecord(asset)) continue;
    const safeUrl = sanitizeUpdateUrl(asset.browser_download_url);
    if (!safeUrl) continue;
    const name = typeof asset.name === 'string' ? asset.name.toLowerCase() : '';
    if (name.endsWith('.exe')) return safeUrl;
    if (!fallback && /\.(exe|msi|dmg|pkg|zip|7z)$/.test(name)) {
      fallback = safeUrl;
    }
  }
  return fallback;
}

export class UpdateChecker {
  private readonly currentVersion: string;
  private readonly fetchImpl: UpdateFetch;
  private readonly apiUrl: string;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private cached: UpdateCheckResult | null = null;

  constructor(options: UpdateCheckerOptions) {
    this.currentVersion = String(options.currentVersion ?? '').trim();
    this.apiUrl = options.apiUrl ?? DEFAULT_UPDATE_API_URL;
    this.fetchImpl =
      options.fetchImpl ??
      ((url, init) => fetch(url, init) as unknown as Promise<UpdateFetchResponse>);
    this.cacheTtlMs =
      typeof options.cacheTtlMs === 'number' &&
      Number.isFinite(options.cacheTtlMs) &&
      options.cacheTtlMs >= 0
        ? options.cacheTtlMs
        : UPDATE_CACHE_TTL_MS;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : UPDATE_DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  invalidateCache(): void {
    this.cached = null;
  }

  async check(options: { forceRefresh?: boolean } = {}): Promise<UpdateCheckResult> {
    const forceRefresh = options?.forceRefresh === true;
    if (
      !forceRefresh &&
      this.cached &&
      this.now() - this.cached.checkedAt < this.cacheTtlMs
    ) {
      return { ...this.cached, fromCache: true };
    }

    const result = await this.fetchLatestRelease();
    if (result.status !== 'error') {
      this.cached = result;
      return { ...result, fromCache: false };
    }
    return { ...result, fromCache: false };
  }

  private baseResult(checkedAt: number): Pick<
    UpdateCheckResult,
    'currentVersion' | 'checkedAt' | 'fromCache'
  > {
    return { currentVersion: this.currentVersion, checkedAt, fromCache: false };
  }

  private errorResult(checkedAt: number, message: string): UpdateCheckResult {
    return {
      status: 'error',
      ...this.baseResult(checkedAt),
      message
    };
  }

  private async fetchLatestRelease(): Promise<UpdateCheckResult> {
    const checkedAt = this.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error('UPDATE_TIMEOUT'));
      }, this.timeoutMs);
      timer.unref?.();
    });

    try {
      let response: UpdateFetchResponse;
      try {
        response = await Promise.race([
          this.fetchImpl(this.apiUrl, {
            method: 'GET',
            headers: {
              Accept: 'application/vnd.github+json',
              'User-Agent': `LinkSwift-Desktop/${this.currentVersion || 'unknown'}`,
              'X-GitHub-Api-Version': '2022-11-28'
            },
            signal: controller.signal
          }),
          timeoutPromise
        ]);
      } catch {
        return this.errorResult(
          checkedAt,
          timedOut
            ? '请求 GitHub 更新服务超时，请检查网络连接后重试'
            : '无法连接 GitHub 更新服务，请检查网络连接后重试'
        );
      }

      const status = typeof response?.status === 'number' ? response.status : 0;
      if (status === 404) {
        return {
          status: 'no-release',
          ...this.baseResult(checkedAt),
          message: 'GitHub 仓库尚未发布任何正式版本'
        };
      }
      if (status === 403) {
        return {
          status: 'rate-limited',
          ...this.baseResult(checkedAt),
          message: 'GitHub API 请求受限（HTTP 403 限流），请稍后再试或直接前往 GitHub Releases 查看'
        };
      }
      if (!response || response.ok !== true) {
        return this.errorResult(
          checkedAt,
          `检查更新失败（HTTP ${status > 0 ? status : '未知'}）`
        );
      }

      let payload: unknown;
      try {
        // Body reading shares the same timeout race and abort signal as the fetch.
        payload = await Promise.race([response.json(), timeoutPromise]);
      } catch {
        return this.errorResult(
          checkedAt,
          timedOut
            ? '读取 GitHub 更新数据超时，请检查网络连接后重试'
            : '更新服务返回了无法解析的数据'
        );
      }
      if (!isPlainRecord(payload)) {
        return this.errorResult(checkedAt, '更新服务返回了无效的 Release 数据');
      }

      const latestVersion = normalizeVersionTag(payload.tag_name);
      if (!latestVersion) {
        return this.errorResult(checkedAt, '更新服务返回的版本号格式无效');
      }
      const currentNormalized = normalizeVersionTag(this.currentVersion);
      if (!currentNormalized) {
        return this.errorResult(checkedAt, '当前应用版本号无法解析，无法比较版本');
      }

      const tagLabel =
        typeof payload.tag_name === 'string' ? payload.tag_name.trim() : `v${latestVersion}`;
      const releaseUrl = sanitizeUpdateUrl(payload.html_url) ?? undefined;
      const downloadUrl = pickSafeDownloadUrl(payload);
      const publishedAt =
        typeof payload.published_at === 'string' && payload.published_at.trim().length <= 64
          ? payload.published_at.trim()
          : undefined;
      const releaseNotes = sanitizeReleaseNotes(payload.body);
      const releaseName = sanitizeReleaseName(payload.name, tagLabel);

      const cmp = compareVersions(latestVersion, currentNormalized);
      if (cmp === null) {
        return this.errorResult(checkedAt, '版本号比较失败，请稍后重试');
      }

      const hasUpdate = cmp > 0;
      return {
        status: hasUpdate ? 'update-available' : 'up-to-date',
        ...this.baseResult(checkedAt),
        latestVersion,
        releaseName,
        ...(releaseNotes ? { releaseNotes } : {}),
        ...(releaseUrl ? { releaseUrl } : {}),
        ...(downloadUrl ? { downloadUrl } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        message: hasUpdate
          ? `发现新版本 v${latestVersion}，当前版本 v${currentNormalized}`
          : `当前已是最新版本 v${currentNormalized}`
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
