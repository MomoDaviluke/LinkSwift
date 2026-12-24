import { randomUUID } from 'node:crypto';
import { getPanByUrl, isHttpUrl, PANS } from '../../shared/pans';
import type {
  DownloadStatus,
  PanId,
  ResourceLedgerItem,
  ResourceLedgerUpsertInput
} from '../../shared/types';
import { AtomicJsonWriter, readJsonSafe } from './atomic-json';

const DEFAULT_MAX_UNPINNED = 500;
const MAX_URL_LENGTH = 2048;
const MAX_TITLE_LENGTH = 200;
const MAX_EXTRACT_CODE_LENGTH = 16;
const MAX_LOCAL_PATH_LENGTH = 1024;
const MAX_TAGS = 12;
const MAX_TAG_LENGTH = 32;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const HAS_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

const VALID_PAN_IDS = new Set<PanId>(PANS.map((pan) => pan.id));
const VALID_LEDGER_STATUSES = new Set<DownloadStatus | 'saved'>([
  'queued',
  'probing',
  'downloading',
  'paused',
  'merging',
  'completed',
  'error',
  'expired',
  'canceled',
  'saved'
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim().slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeLocalPath(raw: unknown): string | undefined {
  const cleaned = sanitizeText(raw, MAX_LOCAL_PATH_LENGTH);
  if (!cleaned) return undefined;
  if (cleaned.startsWith('\\\\') || cleaned.startsWith('//')) {
    return undefined;
  }
  return cleaned;
}

function sanitizePanId(raw: unknown): PanId | undefined {
  if (typeof raw === 'string' && VALID_PAN_IDS.has(raw as PanId)) {
    return raw as PanId;
  }
  return undefined;
}

function sanitizeStatus(raw: unknown): (DownloadStatus | 'saved') | undefined {
  if (typeof raw === 'string' && VALID_LEDGER_STATUSES.has(raw as DownloadStatus | 'saved')) {
    return raw as DownloadStatus | 'saved';
  }
  return undefined;
}

function sanitizeSizeBytes(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return undefined;
}

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of raw) {
    const clean = sanitizeText(item, MAX_TAG_LENGTH);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    tags.push(clean);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

function mergeTags(existing: string[], incoming: unknown): string[] {
  if (!Array.isArray(incoming)) {
    return [...existing];
  }
  const seen = new Set<string>(existing);
  const merged = [...existing];
  for (const item of incoming) {
    const clean = sanitizeText(item, MAX_TAG_LENGTH);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    merged.push(clean);
    if (merged.length >= MAX_TAGS) break;
  }
  return merged;
}

function normalizeLedgerUrl(raw: unknown): { url: string; key: string } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  if (HAS_CONTROL_CHARS_RE.test(trimmed)) return null;
  if (!isHttpUrl(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  const url = parsed.toString();
  const normalizedPath = parsed.pathname.replace(/\/+$/, '') || '/';
  const key = `${parsed.origin}${normalizedPath}${parsed.search}${parsed.hash}`;
  return { url, key };
}

function deriveTitleFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (last) {
      try {
        const decoded = sanitizeText(decodeURIComponent(last), MAX_TITLE_LENGTH);
        if (decoded) return decoded;
      } catch {
        const rawSeg = sanitizeText(last, MAX_TITLE_LENGTH);
        if (rawSeg) return rawSeg;
      }
    }
    return sanitizeText(parsed.hostname, MAX_TITLE_LENGTH) ?? '未命名资源';
  } catch {
    return '未命名资源';
  }
}

function cloneItem(item: ResourceLedgerItem): ResourceLedgerItem {
  return {
    ...item,
    tags: [...item.tags]
  };
}

export interface ResourceLedgerStoreOptions {
  maxUnpinned?: number;
}

export class ResourceLedgerStore {
  private readonly writer: AtomicJsonWriter;
  private readonly maxUnpinned: number;
  private items: ResourceLedgerItem[] = [];
  private readonly keyById = new Map<string, string>();
  private readonly idByKey = new Map<string, string>();

  constructor(filePath: string, options: ResourceLedgerStoreOptions = {}) {
    this.writer = new AtomicJsonWriter(filePath);
    const rawCap = options.maxUnpinned;
    this.maxUnpinned =
      typeof rawCap === 'number' && Number.isFinite(rawCap) && rawCap >= 0
        ? Math.floor(rawCap)
        : DEFAULT_MAX_UNPINNED;
    this.loadPersisted(filePath);
  }

  list(): ResourceLedgerItem[] {
    return this.items.map(cloneItem);
  }

  async upsert(input: ResourceLedgerUpsertInput): Promise<ResourceLedgerItem> {
    const normalized = normalizeLedgerUrl(input?.url);
    if (!normalized) {
      throw new Error('Only http(s) URLs without embedded credentials are allowed in ResourceLedgerStore');
    }

    const headUpdatedAt = this.items[0]?.updatedAt ?? 0;
    const now = Math.max(Date.now(), headUpdatedAt);
    const existingId = this.idByKey.get(normalized.key);
    const title = sanitizeText(input.title, MAX_TITLE_LENGTH);
    const panId = sanitizePanId(input.panId) ?? getPanByUrl(normalized.url)?.id;
    const extractCode = sanitizeText(input.extractCode, MAX_EXTRACT_CODE_LENGTH);
    const localPath = sanitizeLocalPath(input.localPath);
    const sizeBytes = sanitizeSizeBytes(input.sizeBytes);
    const status = sanitizeStatus(input.status);

    let savedItem: ResourceLedgerItem;

    if (existingId) {
      const idx = this.items.findIndex((item) => item.id === existingId);
      const existing = idx !== -1 ? this.items[idx] : undefined;
      if (existing) {
        this.items.splice(idx, 1);
        savedItem = {
          id: existing.id,
          title: title ?? existing.title,
          url: existing.url,
          panId: panId ?? existing.panId,
          extractCode: extractCode ?? existing.extractCode,
          localPath: localPath ?? existing.localPath,
          sizeBytes: sizeBytes ?? existing.sizeBytes,
          status: status ?? existing.status ?? 'saved',
          pinned: typeof input.pinned === 'boolean' ? input.pinned : existing.pinned,
          tags: mergeTags(existing.tags, input.tags),
          createdAt: existing.createdAt,
          updatedAt: Math.max(now, existing.updatedAt)
        };
      } else {
        this.idByKey.delete(normalized.key);
        savedItem = this.createNewItem(normalized, {
          title,
          panId,
          extractCode,
          localPath,
          sizeBytes,
          status,
          pinned: input.pinned === true,
          tags: sanitizeTags(input.tags),
          now
        });
      }
    } else {
      savedItem = this.createNewItem(normalized, {
        title,
        panId,
        extractCode,
        localPath,
        sizeBytes,
        status,
        pinned: input.pinned === true,
        tags: sanitizeTags(input.tags),
        now
      });
    }

    this.items.unshift(savedItem);
    this.keyById.set(savedItem.id, normalized.key);
    this.idByKey.set(normalized.key, savedItem.id);

    this.enforceUnpinnedCap();

    const snapshot = cloneItem(savedItem);
    await this.writer.scheduleWrite(() => this.items);
    return snapshot;
  }

  async togglePin(id: string): Promise<ResourceLedgerItem | null> {
    const idx = this.items.findIndex((entry) => entry.id === id);
    if (idx === -1) return null;

    const item = this.items[idx];
    const headUpdatedAt = this.items[0]?.updatedAt ?? 0;
    item.pinned = !item.pinned;
    item.updatedAt = Math.max(Date.now(), item.updatedAt, headUpdatedAt);

    // Keep items consistently ordered by recency (updatedAt desc) before applying cap
    this.items.splice(idx, 1);
    this.items.unshift(item);

    if (!item.pinned) {
      this.enforceUnpinnedCap();
    }

    const snapshot = cloneItem(item);
    await this.writer.scheduleWrite(() => this.items);
    return snapshot;
  }

  async remove(id: string): Promise<boolean> {
    const idx = this.items.findIndex((entry) => entry.id === id);
    if (idx === -1) return false;

    this.items.splice(idx, 1);
    const key = this.keyById.get(id);
    this.keyById.delete(id);
    if (key && this.idByKey.get(key) === id) {
      this.idByKey.delete(key);
    }

    await this.writer.scheduleWrite(() => this.items);
    return true;
  }

  async clearUnpinned(): Promise<number> {
    let removed = 0;
    const kept: ResourceLedgerItem[] = [];

    for (const item of this.items) {
      if (item.pinned) {
        kept.push(item);
      } else {
        removed++;
        const key = this.keyById.get(item.id);
        this.keyById.delete(item.id);
        if (key && this.idByKey.get(key) === item.id) {
          this.idByKey.delete(key);
        }
      }
    }

    this.items = kept;
    if (removed > 0) {
      await this.writer.scheduleWrite(() => this.items);
    }
    return removed;
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }

  private createNewItem(
    normalized: { url: string; key: string },
    fields: {
      title?: string;
      panId?: PanId;
      extractCode?: string;
      localPath?: string;
      sizeBytes?: number;
      status?: DownloadStatus | 'saved';
      pinned: boolean;
      tags: string[];
      now: number;
    }
  ): ResourceLedgerItem {
    return {
      id: randomUUID(),
      title: fields.title ?? deriveTitleFromUrl(normalized.url),
      url: normalized.url,
      ...(fields.panId ? { panId: fields.panId } : {}),
      ...(fields.extractCode ? { extractCode: fields.extractCode } : {}),
      ...(fields.localPath ? { localPath: fields.localPath } : {}),
      ...(fields.sizeBytes !== undefined ? { sizeBytes: fields.sizeBytes } : {}),
      status: fields.status ?? 'saved',
      pinned: fields.pinned,
      tags: fields.tags,
      createdAt: fields.now,
      updatedAt: fields.now
    };
  }

  private enforceUnpinnedCap(): void {
    let unpinnedSeen = 0;
    const kept: ResourceLedgerItem[] = [];

    for (const item of this.items) {
      if (item.pinned) {
        kept.push(item);
        continue;
      }
      if (unpinnedSeen < this.maxUnpinned) {
        unpinnedSeen++;
        kept.push(item);
      } else {
        const key = this.keyById.get(item.id);
        this.keyById.delete(item.id);
        if (key && this.idByKey.get(key) === item.id) {
          this.idByKey.delete(key);
        }
      }
    }

    this.items = kept;
  }

  private loadPersisted(filePath: string): void {
    const raw = readJsonSafe<unknown>(filePath, []);
    if (!Array.isArray(raw)) return;

    const now = Date.now();
    const candidates: Array<{ item: ResourceLedgerItem; key: string; rawId?: string }> = [];

    for (const entry of raw) {
      if (!isRecord(entry)) continue;
      const normalized = normalizeLedgerUrl(entry.url);
      if (!normalized) continue;

      const createdAt =
        typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
          ? entry.createdAt
          : now;
      const updatedAt =
        typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
          ? entry.updatedAt
          : createdAt;

      const panId = sanitizePanId(entry.panId) ?? getPanByUrl(normalized.url)?.id;
      const extractCode = sanitizeText(entry.extractCode, MAX_EXTRACT_CODE_LENGTH);
      const localPath = sanitizeLocalPath(entry.localPath);
      const sizeBytes = sanitizeSizeBytes(entry.sizeBytes);
      const status = sanitizeStatus(entry.status) ?? 'saved';
      const rawId = sanitizeText(entry.id, 64);

      const item: ResourceLedgerItem = {
        id: rawId ?? '',
        title: sanitizeText(entry.title, MAX_TITLE_LENGTH) ?? deriveTitleFromUrl(normalized.url),
        url: normalized.url,
        ...(panId ? { panId } : {}),
        ...(extractCode ? { extractCode } : {}),
        ...(localPath ? { localPath } : {}),
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        status,
        pinned: entry.pinned === true,
        tags: sanitizeTags(entry.tags),
        createdAt,
        updatedAt
      };

      candidates.push({ item, key: normalized.key, rawId });
    }

    // Sort newest-first (with pinned tie-breaker) BEFORE deduplicating so newer/pinned duplicates win
    candidates.sort((a, b) => {
      if (b.item.updatedAt !== a.item.updatedAt) {
        return b.item.updatedAt - a.item.updatedAt;
      }
      if (a.item.pinned !== b.item.pinned) {
        return a.item.pinned ? -1 : 1;
      }
      return 0;
    });

    const mergedByKey = new Map<string, ResourceLedgerItem>();
    const seenIds = new Set<string>();

    for (const { item, key, rawId } of candidates) {
      const existing = mergedByKey.get(key);
      if (!existing) {
        const id = rawId && !seenIds.has(rawId) ? rawId : randomUUID();
        seenIds.add(id);
        mergedByKey.set(key, { ...item, id });
      } else {
        existing.pinned = existing.pinned || item.pinned;
        existing.createdAt = Math.min(existing.createdAt, item.createdAt);
        existing.updatedAt = Math.max(existing.updatedAt, item.updatedAt);
        if (!existing.panId && item.panId) existing.panId = item.panId;
        if (!existing.extractCode && item.extractCode) existing.extractCode = item.extractCode;
        if (!existing.localPath && item.localPath) existing.localPath = item.localPath;
        if (existing.sizeBytes === undefined && item.sizeBytes !== undefined) {
          existing.sizeBytes = item.sizeBytes;
        }
        existing.tags = mergeTags(existing.tags, item.tags);
      }
    }

    const loaded = Array.from(mergedByKey.entries()).sort(
      (a, b) => b[1].updatedAt - a[1].updatedAt
    );

    for (const [key, item] of loaded) {
      this.items.push(item);
      this.keyById.set(item.id, key);
      this.idByKey.set(key, item.id);
    }

    this.enforceUnpinnedCap();
  }
}
