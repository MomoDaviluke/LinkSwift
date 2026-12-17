import { clamp } from '../../shared/format';
import type { SegmentProgress } from '../../shared/types';

export const DEFAULT_MIN_CHUNK_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MIN_SPLIT_REMAINING = 2 * 1024 * 1024;

export function planSegments(
  totalBytes: number,
  threads: number,
  minChunkBytes = DEFAULT_MIN_CHUNK_BYTES
): SegmentProgress[] {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return [];
  }

  const total = Math.floor(totalBytes);
  if (total <= 0) {
    return [];
  }

  const safeThreads = clamp(Math.floor(Number.isFinite(threads) ? threads : 1), 1, 16);
  const safeMinChunk = Math.max(
    1,
    Math.floor(Number.isFinite(minChunkBytes) ? minChunkBytes : DEFAULT_MIN_CHUNK_BYTES)
  );
  const actualThreads = Math.max(1, Math.min(safeThreads, Math.floor(total / safeMinChunk)));

  if (actualThreads === 1) {
    return [
      {
        index: 0,
        start: 0,
        end: total - 1,
        downloaded: 0,
        state: 'pending'
      }
    ];
  }

  const baseSize = Math.floor(total / actualThreads);
  const remainder = total % actualThreads;
  const segments: SegmentProgress[] = [];

  let offset = 0;
  for (let i = 0; i < actualThreads; i++) {
    const size = baseSize + (i < remainder ? 1 : 0);
    const start = offset;
    const end = offset + size - 1;
    offset = end + 1;

    segments.push({
      index: i,
      start,
      end,
      downloaded: 0,
      state: 'pending'
    });
  }

  return segments;
}

export function stealSegment(
  segments: SegmentProgress[],
  minSplitRemaining = DEFAULT_MIN_SPLIT_REMAINING
): SegmentProgress | null {
  const threshold = Math.max(
    2,
    Math.floor(Number.isFinite(minSplitRemaining) ? minSplitRemaining : DEFAULT_MIN_SPLIT_REMAINING)
  );

  let best: SegmentProgress | null = null;
  let bestRemaining = 0;

  for (const seg of segments) {
    if (seg.state !== 'active') continue;
    const total = seg.end - seg.start + 1;
    const remaining = total - seg.downloaded;
    if (remaining >= threshold && remaining > bestRemaining) {
      best = seg;
      bestRemaining = remaining;
    }
  }

  if (!best) {
    return null;
  }

  const currentPos = best.start + best.downloaded;
  const splitOffset = currentPos + Math.floor(bestRemaining / 2);

  if (splitOffset <= currentPos || splitOffset > best.end) {
    return null;
  }

  const stolen: SegmentProgress = {
    index: segments.length,
    start: splitOffset,
    end: best.end,
    downloaded: 0,
    state: 'pending'
  };

  best.end = splitOffset - 1;
  segments.push(stolen);
  return stolen;
}
