import { clamp, MAX_DOWNLOAD_THREADS } from '../../shared/format';
import type { SegmentProgress } from '../../shared/types';

export const DEFAULT_MIN_CHUNK_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MIN_SPLIT_REMAINING = 512 * 1024;
const SLOW_SEGMENT_MEDIAN_FLOOR_BPS = 128 * 1024;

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

  const safeThreads = clamp(
    Math.floor(Number.isFinite(threads) ? threads : 1),
    1,
    MAX_DOWNLOAD_THREADS
  );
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

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function stealSegment(
  segments: SegmentProgress[],
  minSplitRemaining = DEFAULT_MIN_SPLIT_REMAINING,
  segmentSpeeds?: ReadonlyMap<number, number>
): SegmentProgress | null {
  const threshold = Math.max(
    2,
    Math.floor(Number.isFinite(minSplitRemaining) ? minSplitRemaining : DEFAULT_MIN_SPLIT_REMAINING)
  );

  let best: SegmentProgress | null = null;
  let bestRemaining = 0;
  let bestScore = -1;

  const positiveSpeeds: number[] = [];
  if (segmentSpeeds && segmentSpeeds.size > 0) {
    for (const seg of segments) {
      if (seg.state !== 'active') continue;
      const speed = segmentSpeeds.get(seg.index);
      if (typeof speed === 'number' && Number.isFinite(speed) && speed > 0) {
        positiveSpeeds.push(speed);
      }
    }
  }
  const medianSpeed = computeMedian(positiveSpeeds);

  for (const seg of segments) {
    if (seg.state !== 'active') continue;
    const total = seg.end - seg.start + 1;
    const remaining = total - seg.downloaded;
    if (remaining < threshold) continue;

    let score = remaining;
    if (medianSpeed > 0 && segmentSpeeds) {
      const rawSpeed = segmentSpeeds.get(seg.index);
      // Use medianSpeed for warm-up segments without a sample so brand-new segments
      // aren't misclassified as infinitely slow.
      const effectiveSpeed =
        typeof rawSpeed === 'number' && Number.isFinite(rawSpeed) && rawSpeed > 0
          ? rawSpeed
          : medianSpeed;
      score = remaining / Math.max(effectiveSpeed, 1);
    }

    if (score > bestScore || (score === bestScore && remaining > bestRemaining)) {
      best = seg;
      bestRemaining = remaining;
      bestScore = score;
    }
  }

  if (!best) {
    return null;
  }

  const bestSpeed = segmentSpeeds?.get(best.index);
  const isMarkedlySlow =
    typeof bestSpeed === 'number' &&
    Number.isFinite(bestSpeed) &&
    bestSpeed > 0 &&
    medianSpeed >= SLOW_SEGMENT_MEDIAN_FLOOR_BPS &&
    bestSpeed < medianSpeed * 0.35;
  const keepFraction = isMarkedlySlow ? 0.25 : 0.5;
  const currentPos = best.start + best.downloaded;
  const splitOffset = currentPos + Math.max(1, Math.floor(bestRemaining * keepFraction));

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
