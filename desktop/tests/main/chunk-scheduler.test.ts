import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MIN_CHUNK_BYTES,
  DEFAULT_MIN_SPLIT_REMAINING,
  planSegments,
  stealSegment
} from '../../src/main/download/chunk-scheduler';
import type { SegmentProgress } from '../../src/shared/types';

function assertContiguousCover(segments: SegmentProgress[], totalBytes: number): void {
  expect(segments.length).toBeGreaterThan(0);
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  expect(sorted[0].start).toBe(0);
  expect(sorted[sorted.length - 1].end).toBe(totalBytes - 1);

  let covered = 0;
  for (let i = 0; i < sorted.length; i++) {
    const seg = sorted[i];
    expect(seg.start).toBeLessThanOrEqual(seg.end);
    if (i > 0) {
      expect(sorted[i - 1].end + 1).toBe(seg.start);
    }
    covered += seg.end - seg.start + 1;
  }
  expect(covered).toBe(totalBytes);
}

describe('chunk-scheduler', () => {
  describe('planSegments', () => {
    it('exports expected default thresholds', () => {
      expect(DEFAULT_MIN_CHUNK_BYTES).toBe(2 * 1024 * 1024);
      expect(DEFAULT_MIN_SPLIT_REMAINING).toBe(512 * 1024);
    });

    it('returns empty array for zero or negative byte lengths', () => {
      expect(planSegments(0, 8)).toEqual([]);
      expect(planSegments(-1, 8)).toEqual([]);
      expect(planSegments(-1024, 4)).toEqual([]);
    });

    it('returns a single segment when totalBytes is smaller than minChunkBytes', () => {
      const segs = planSegments(512 * 1024, 8, 2 * 1024 * 1024);
      expect(segs).toEqual([
        { index: 0, start: 0, end: 512 * 1024 - 1, downloaded: 0, state: 'pending' }
      ]);
      assertContiguousCover(segs, 512 * 1024);
    });

    it('splits 4MB into 8 contiguous segments when minChunkBytes is 256KB', () => {
      const total = 4 * 1024 * 1024;
      const segs = planSegments(total, 8, 256 * 1024);
      expect(segs).toHaveLength(8);
      assertContiguousCover(segs, total);
      for (let i = 0; i < segs.length; i++) {
        expect(segs[i].index).toBe(i);
        expect(segs[i].downloaded).toBe(0);
        expect(segs[i].state).toBe('pending');
      }
    });

    it('handles non-divisible large file sizes without gaps or overlaps', () => {
      const total = 100_000_019; // prime-ish large byte count
      const segs = planSegments(total, 11, 2 * 1024 * 1024);
      expect(segs).toHaveLength(11);
      assertContiguousCover(segs, total);
    });

    it('clamps thread counts to [1, 64]', () => {
      const total = 64 * 1024 * 1024;
      const zeroThreads = planSegments(total, 0, 1024 * 1024);
      expect(zeroThreads).toHaveLength(1);
      assertContiguousCover(zeroThreads, total);

      const negativeThreads = planSegments(total, -5, 1024 * 1024);
      expect(negativeThreads).toHaveLength(1);

      const hugeThreads = planSegments(total, 99, 1024 * 1024);
      expect(hugeThreads).toHaveLength(64);
      assertContiguousCover(hugeThreads, total);
    });

    it('respects actualThreads = max(1, min(clampedThreads, floor(totalBytes / minChunkBytes)))', () => {
      const total = 5 * 1024 * 1024;
      const segs = planSegments(total, 8, 2 * 1024 * 1024);
      // floor(5MB / 2MB) = 2
      expect(segs).toHaveLength(2);
      assertContiguousCover(segs, total);
    });
  });

  describe('stealSegment', () => {
    it('splits the active segment with the largest remaining bytes in half and conserves total bytes', () => {
      const total = 8 * 1024 * 1024;
      const segs = planSegments(total, 2, 1024 * 1024);
      segs[0].state = 'active';
      segs[0].downloaded = 3 * 1024 * 1024; // 1MB remaining
      segs[1].state = 'active';
      segs[1].downloaded = 512 * 1024; // 3.5MB remaining (largest)

      const originalSeg1End = segs[1].end;
      const stolen = stealSegment(segs, 1024 * 1024);

      expect(stolen).not.toBeNull();
      expect(segs).toHaveLength(3);
      expect(stolen!.index).toBe(2);
      expect(stolen!.state).toBe('pending');
      expect(stolen!.downloaded).toBe(0);
      expect(stolen!.end).toBe(originalSeg1End);
      expect(segs[1].end + 1).toBe(stolen!.start);
      expect(stolen!.start).toBeGreaterThan(segs[1].start + segs[1].downloaded);
      assertContiguousCover(segs, total);
    });

    it('returns null when no active segment has enough remaining bytes', () => {
      const segs: SegmentProgress[] = [
        { index: 0, start: 0, end: 1024 * 1024 - 1, downloaded: 900 * 1024, state: 'active' },
        { index: 1, start: 1024 * 1024, end: 5 * 1024 * 1024 - 1, downloaded: 0, state: 'done' }
      ];

      expect(stealSegment(segs, 512 * 1024)).toBeNull();
      expect(segs).toHaveLength(2);
    });

    it('ignores pending, done, and error segments when looking for steal targets', () => {
      const segs: SegmentProgress[] = [
        { index: 0, start: 0, end: 10 * 1024 * 1024 - 1, downloaded: 0, state: 'pending' },
        { index: 1, start: 10 * 1024 * 1024, end: 20 * 1024 * 1024 - 1, downloaded: 0, state: 'error' }
      ];

      expect(stealSegment(segs, 1024)).toBeNull();
    });

    it('conserves exact byte ranges across multiple consecutive steals', () => {
      const total = 4 * 1024 * 1024 + 137;
      const segs = planSegments(total, 1, 1024);
      segs[0].state = 'active';
      segs[0].downloaded = 12345;

      const s1 = stealSegment(segs, 256 * 1024);
      expect(s1).not.toBeNull();
      s1!.state = 'active';
      s1!.downloaded = 4096;

      const s2 = stealSegment(segs, 256 * 1024);
      expect(s2).not.toBeNull();
      s2!.state = 'active';

      const s3 = stealSegment(segs, 256 * 1024);
      expect(s3).not.toBeNull();

      assertContiguousCover(segs, total);
    });

    it('prioritizes slower active segments by ETA and steals 75% from markedly slow stragglers', () => {
      const total = 16 * 1024 * 1024;
      const segs = planSegments(total, 3, 1024 * 1024);
      for (const s of segs) {
        s.state = 'active';
      }
      // seg 0: fast (10 MB/s), largest remaining (~5.33 MB)
      // seg 1: fast (10 MB/s), ~5.33 MB remaining
      // seg 2: slow straggler (500 KB/s), slightly smaller remaining (~4 MB)
      segs[2].downloaded = (segs[2].end - segs[2].start + 1) - 4 * 1024 * 1024;

      const speeds = new Map<number, number>([
        [0, 10 * 1024 * 1024],
        [1, 10 * 1024 * 1024],
        [2, 500 * 1024]
      ]);

      const stolen = stealSegment(segs, 512 * 1024, speeds);
      expect(stolen).not.toBeNull();
      // Must steal from slow seg 2, leaving ~25% (1 MiB) on seg 2 and giving ~75% (3 MiB) to stolen
      const seg2Remaining = segs[2].end - (segs[2].start + segs[2].downloaded) + 1;
      const stolenSize = stolen!.end - stolen!.start + 1;
      expect(seg2Remaining).toBe(1024 * 1024);
      expect(stolenSize).toBe(3 * 1024 * 1024);
      assertContiguousCover(segs, total);
    });
  });
});
