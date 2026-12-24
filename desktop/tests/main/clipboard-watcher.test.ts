import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClipboardWatcher,
  scrubUrlSecrets,
  stripSensitiveQueryParams
} from '../../src/main/clipboard-watcher';
import type { ClipboardLinkEvent } from '../../src/shared/types';

describe('stripSensitiveQueryParams', () => {
  it('removes sensitive query parameters case-insensitively while preserving benign params and hash', () => {
    const raw =
      'https://cdn.example.com/pkg.zip?access_token=A&TOKEN=B&Stoken=C&BDUSS=D&sig=E&sign=F&auth=G&key=H&secret=I&password=J&pwd=K&cookie=L&download=1#part';
    expect(stripSensitiveQueryParams(raw)).toBe('https://cdn.example.com/pkg.zip?download=1#part');
  });

  it('removes extended signature, OAuth, session, API key, and cloud signed URL parameters', () => {
    const raw =
      'https://storage.example.com/obj.bin?signature=S&authorization=Bearer&sessionid=SID&session=SS&refresh_token=RT&id_token=IT&api_key=AK1&apikey=AK2&X-Amz-Signature=AMZ&X-Amz-Security-Token=AMZT&x-oss-signature=OSS&x-goog-signature=GOOG&keep=ok';
    expect(stripSensitiveQueryParams(raw)).toBe('https://storage.example.com/obj.bin?keep=ok');
  });

  it('removes cloud CDN STS tokens, prefixes, auth_key, passcode, and *_token / *-token params', () => {
    const raw =
      'https://cdn.example.com/file.zip?x-oss-security-token=OST&x-oss-access-key-id=OAKI&x-oss-credential=OCRED&x-oss-expires=123&auth_key=AK&x-cos-signature=CSIG&x-cos-security-token=CTOK&q-signature=QSIG&x-amz-credential=ACRED&x-goog-algorithm=GA&passcode=9999&upload_token=UT&x-session-token=ST&ok=1';
    expect(stripSensitiveQueryParams(raw)).toBe('https://cdn.example.com/file.zip?ok=1');
  });

  it('scrubs Quark src_auth_key and *_auth_key / *-auth-key params while keeping sp=100 intact for speed-cap diagnostics', () => {
    const raw =
      'https://dl-pc-zb.drive.quark.cn/file.bin?sp=100&src_auth_key=SECRET_123&custom_auth_key=SECRET_456&x-auth-key=SECRET_789';
    expect(stripSensitiveQueryParams(raw)).toBe('https://dl-pc-zb.drive.quark.cn/file.bin?sp=100');
    expect(scrubUrlSecrets(raw)).toBe('https://dl-pc-zb.drive.quark.cn/file.bin?sp=100');
  });

  it('scrubs sensitive parameters inside hash fragments while preserving plain fragments', () => {
    expect(
      stripSensitiveQueryParams('https://example.com/file#access_token=SECRET&foo=1')
    ).toBe('https://example.com/file#foo=1');
    expect(
      stripSensitiveQueryParams('https://example.com/file#access_token=SECRET&id_token=ID')
    ).toBe('https://example.com/file');
    expect(
      stripSensitiveQueryParams('https://example.com/app#/cb?access_token=SECRET&x=1')
    ).toBe('https://example.com/app#/cb?x=1');
    expect(
      stripSensitiveQueryParams('https://example.com/app#/cb?refresh_token=RT')
    ).toBe('https://example.com/app#/cb');
    expect(stripSensitiveQueryParams('https://example.com/docs#section')).toBe(
      'https://example.com/docs#section'
    );
    expect(stripSensitiveQueryParams('https://example.com/app#/route/path')).toBe(
      'https://example.com/app#/route/path'
    );
    expect(stripSensitiveQueryParams('https://example.com/page#tab=overview')).toBe(
      'https://example.com/page#tab=overview'
    );
  });

  it('keeps clean http/https URLs unchanged', () => {
    expect(stripSensitiveQueryParams('https://example.com/a/b.zip?v=2')).toBe(
      'https://example.com/a/b.zip?v=2'
    );
    expect(stripSensitiveQueryParams('http://example.com/file.iso')).toBe(
      'http://example.com/file.iso'
    );
  });

  it('rejects embedded credentials, non-http schemes, control characters, and malformed URLs', () => {
    expect(stripSensitiveQueryParams('https://user:pass@example.com/file.zip')).toBeNull();
    expect(stripSensitiveQueryParams('https://user@example.com/file.zip')).toBeNull();
    expect(stripSensitiveQueryParams('javascript:alert(1)')).toBeNull();
    expect(stripSensitiveQueryParams('file:///C:/Windows/win.ini')).toBeNull();
    expect(stripSensitiveQueryParams('data:text/plain;base64,SGVsbG8=')).toBeNull();
    expect(stripSensitiveQueryParams('https://example.com/file.zip\r\n')).toBe('https://example.com/file.zip');
    expect(stripSensitiveQueryParams('https://example.com/a\nb.zip')).toBeNull();
    expect(stripSensitiveQueryParams('not a url')).toBeNull();
    expect(stripSensitiveQueryParams('')).toBeNull();
  });
});

describe('ClipboardWatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T10:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('seeds stale pre-existing clipboard text on start and does not emit on boot', () => {
    let text = 'https://pan.baidu.com/s/1staleLink 提取码: ab12';
    const events: ClipboardLinkEvent[] = [];
    const watcher = new ClipboardWatcher({
      readText: () => text,
      onLink: (ev) => events.push(ev),
      intervalMs: 500
    });

    watcher.start();
    vi.advanceTimersByTime(2000);
    expect(events).toHaveLength(0);

    // Changing clipboard to a new share link triggers detection
    text = 'https://pan.quark.cn/s/9newLink 提取码: xy34';
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(1);
    expect(events[0].detected).toEqual({
      kind: 'pan',
      panId: 'quark',
      url: 'https://pan.quark.cn/s/9newLink',
      extractCode: 'xy34'
    });

    watcher.dispose();
  });

  it('seeds stale clipboard text when re-enabled via setEnabled(true)', () => {
    let text = 'https://example.com/before.zip';
    const events: ClipboardLinkEvent[] = [];
    const watcher = new ClipboardWatcher({
      readText: () => text,
      onLink: (ev) => events.push(ev),
      enabled: false,
      intervalMs: 500
    });

    watcher.start();
    text = 'https://example.com/while-disabled.zip';
    vi.advanceTimersByTime(1500);
    expect(events).toHaveLength(0);

    // Toggling on seeds current clipboard and must not pop stale link immediately
    watcher.setEnabled(true);
    vi.advanceTimersByTime(1500);
    expect(events).toHaveLength(0);

    // Only a subsequent new link fires
    text = 'https://example.com/after-enable.zip';
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(1);
    expect(events[0].detected).toEqual({
      kind: 'direct',
      url: 'https://example.com/after-enable.zip'
    });

    watcher.dispose();
  });

  it('detects direct HTTP(S) links and pan share links with extract codes, and deduplicates repeated polls', () => {
    let text = '';
    const events: ClipboardLinkEvent[] = [];
    const watcher = new ClipboardWatcher({
      readText: () => text,
      onLink: (ev) => events.push(ev),
      intervalMs: 500
    });

    watcher.start();

    text = '链接: https://pan.baidu.com/s/1abcDEF 提取码: 7k9p';
    vi.advanceTimersByTime(500);
    vi.advanceTimersByTime(2000);
    expect(events).toHaveLength(1);
    expect(events[0].detected).toEqual({
      kind: 'pan',
      panId: 'baidu',
      url: 'https://pan.baidu.com/s/1abcDEF',
      extractCode: '7k9p'
    });

    text = 'https://cdn.example.com/archive.tar.gz';
    vi.advanceTimersByTime(500);
    vi.advanceTimersByTime(1000);
    expect(events).toHaveLength(2);
    expect(events[1].detected).toEqual({
      kind: 'direct',
      url: 'https://cdn.example.com/archive.tar.gz'
    });

    watcher.dispose();
  });

  it('ignores plain text, empty strings, and strings exceeding maxLength', () => {
    let text = '';
    const events: ClipboardLinkEvent[] = [];
    const matcher = vi.fn(() => ({
      kind: 'direct' as const,
      url: 'https://example.com/mock.zip'
    }));
    const watcher = new ClipboardWatcher({
      readText: () => text,
      onLink: (ev) => events.push(ev),
      matcher,
      maxLength: 64,
      intervalMs: 500
    });

    watcher.start();

    text = '   ';
    vi.advanceTimersByTime(500);
    expect(matcher).not.toHaveBeenCalled();

    text = `https://example.com/${'a'.repeat(65)}`;
    vi.advanceTimersByTime(500);
    expect(matcher).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);

    watcher.dispose();
  });

  it('prevents self-copy feedback loops via ignoreText', () => {
    let text = '';
    const events: ClipboardLinkEvent[] = [];
    const watcher = new ClipboardWatcher({
      readText: () => text,
      onLink: (ev) => events.push(ev),
      intervalMs: 500
    });

    watcher.start();

    const selfCopied = 'https://pan.baidu.com/s/1selfCopied 提取码: 1234';
    watcher.ignoreText(selfCopied);
    text = selfCopied;
    vi.advanceTimersByTime(1500);
    expect(events).toHaveLength(0);

    // Different link triggers and clears ignoredText
    const external = 'https://example.com/external.zip';
    text = external;
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(1);
    expect(events[0].rawText).toBe(external);

    // Manually copying the first link later works again
    text = selfCopied;
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(2);

    watcher.dispose();
  });

  it('respects pauseFor duration clamped to 0..3600_000 ms', () => {
    let text = '';
    const events: ClipboardLinkEvent[] = [];
    const watcher = new ClipboardWatcher({
      readText: () => text,
      onLink: (ev) => events.push(ev),
      intervalMs: 500
    });

    watcher.start();

    watcher.pauseFor(2000);
    text = 'https://example.com/muted.zip';
    vi.advanceTimersByTime(1500);
    expect(events).toHaveLength(0);

    vi.advanceTimersByTime(1000);
    expect(events).toHaveLength(1);

    // Huge value clamps to 1 hour
    watcher.pauseFor(999_999_999);
    text = 'https://example.com/one-hour.zip';
    vi.advanceTimersByTime(3_599_000);
    expect(events).toHaveLength(1);

    vi.advanceTimersByTime(2000);
    expect(events).toHaveLength(2);

    // pauseFor(0) clears mute immediately
    watcher.pauseFor(60_000);
    watcher.pauseFor(0);
    text = 'https://example.com/unmuted.zip';
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(3);

    watcher.dispose();
  });

  it('supports checkNow(true) forcing immediate read even when disabled, paused, or duplicate', () => {
    const text = 'https://pan.lanzoui.com/iTestFile 提取码: abcd';
    const events: ClipboardLinkEvent[] = [];
    const watcher = new ClipboardWatcher({
      readText: () => text,
      onLink: (ev) => events.push(ev),
      enabled: false,
      intervalMs: 500
    });

    watcher.start();
    watcher.pauseFor(60_000);
    watcher.ignoreText(text);

    // Non-forced check respects disabled/paused/dedupe
    expect(watcher.checkNow(false)).toBeNull();

    // Forced check bypasses all guards and returns the event without emitting duplicate onLink
    const forced = watcher.checkNow(true);
    expect(forced).not.toBeNull();
    expect(forced?.detected).toEqual({
      kind: 'pan',
      panId: 'lanzou',
      url: 'https://pan.lanzoui.com/iTestFile',
      extractCode: 'abcd'
    });
    expect(events).toHaveLength(0);

    watcher.dispose();
  });

  it('supports custom LinkMatcher plugin hook', () => {
    let text = '';
    const events: ClipboardLinkEvent[] = [];
    const watcher = new ClipboardWatcher({
      readText: () => text,
      onLink: (ev) => events.push(ev),
      matcher: (raw) =>
        raw.startsWith('custom://')
          ? { kind: 'direct', url: `https://proxy.example.com/${raw.slice(9)}` }
          : null,
      intervalMs: 500
    });

    watcher.start();
    text = 'custom://item-42';
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(1);
    expect(events[0].detected).toEqual({
      kind: 'direct',
      url: 'https://proxy.example.com/item-42'
    });

    watcher.dispose();
  });

  it('recovers gracefully from OS clipboard readText errors and stops after stop()/dispose()', () => {
    let shouldThrow = true;
    let text = 'https://example.com/recovered.zip';
    const events: ClipboardLinkEvent[] = [];
    const watcher = new ClipboardWatcher({
      readText: () => {
        if (shouldThrow) throw new Error('clipboard busy');
        return text;
      },
      onLink: (ev) => events.push(ev),
      intervalMs: 500
    });

    watcher.start();
    vi.advanceTimersByTime(1000);
    expect(events).toHaveLength(0);

    shouldThrow = false;
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(1);

    watcher.stop();
    text = 'https://example.com/after-stop.zip';
    vi.advanceTimersByTime(2000);
    expect(events).toHaveLength(1);

    watcher.dispose();
    expect(watcher.checkNow(true)).toBeNull();
  });

  it('resets lastSeenText when clipboard is cleared so re-copying the same link triggers again', () => {
    let text = 'https://example.com/same.zip';
    const events: ClipboardLinkEvent[] = [];
    const watcher = new ClipboardWatcher({
      readText: () => text,
      onLink: (ev) => events.push(ev),
      intervalMs: 500
    });

    watcher.start();
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(0);

    // Clear clipboard
    text = '';
    vi.advanceTimersByTime(500);

    // Copy the same link again
    text = 'https://example.com/same.zip';
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(1);

    watcher.dispose();
  });
});
