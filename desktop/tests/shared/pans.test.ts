import { describe, expect, it } from 'vitest';
import {
  PANS,
  detectShareLink,
  getPanByUrl,
  getPanMeta,
  isHttpUrl
} from '../../src/shared/pans';
import type { PanId } from '../../src/shared/types';

describe('PANS catalog & metadata', () => {
  it('defines all 10 pans in the expected order', () => {
    const ids = PANS.map((p) => p.id);
    expect(ids).toEqual<PanId[]>([
      'baidu',
      'quark',
      'aliyun',
      'pan123',
      'xunlei',
      'mcloud',
      'tcloud',
      'uc',
      'guangya',
      'lanzou'
    ]);
  });

  it('returns metadata by PanId via getPanMeta with clean authCookieNames', () => {
    const baidu = getPanMeta('baidu');
    expect(baidu.homeUrl).toBe('https://pan.baidu.com/disk/main');
    expect(baidu.domains).toEqual(expect.arrayContaining(['pan.baidu.com', 'yun.baidu.com']));
    expect(baidu.cookieDomains).toEqual(expect.arrayContaining(['baidu.com']));
    expect(baidu.authCookieNames).toEqual(expect.arrayContaining(['BDUSS', 'STOKEN']));

    const pan123 = getPanMeta('pan123');
    expect(pan123.homeUrl).toBe('https://www.123pan.com/');
    expect(pan123.domains).toEqual(
      expect.arrayContaining([
        '123pan.com',
        '123pan.cn',
        '123684.com',
        '123865.com',
        '123952.com',
        '123912.com'
      ])
    );

    const aliyun = getPanMeta('aliyun');
    expect(aliyun.homeUrl).toBe('https://www.alipan.com/drive/file/backup');
    expect(aliyun.authCookieNames).not.toContain('cna');

    const mcloud = getPanMeta('mcloud');
    expect(mcloud.authCookieNames).not.toContain('JSESSIONID');
    expect(mcloud.authCookieNames).toEqual(expect.arrayContaining(['ORCHES-C-TOKEN']));

    const tcloud = getPanMeta('tcloud');
    expect(tcloud.homeUrl).toBe('https://cloud.189.cn/web/main/');
    expect(tcloud.authCookieNames).not.toContain('SESSIONID');
    expect(tcloud.authCookieNames).toEqual(expect.arrayContaining(['COOKIE_LOGIN_USER', 'SSON']));

    const lanzou = getPanMeta('lanzou');
    expect(lanzou.homeUrl).toBe('https://pc.woozooo.com/account.php?action=login');
  });

  it('matches all 9 pans and domain variants via getPanByUrl', () => {
    const cases: Array<[string, PanId]> = [
      ['https://pan.baidu.com/disk/main', 'baidu'],
      ['https://yun.baidu.com/s/1AbCdEfG', 'baidu'],
      ['https://pan.quark.cn/s/abcdef123456', 'quark'],
      ['https://www.alipan.com/s/xyz98765432', 'aliyun'],
      ['https://www.aliyundrive.com/drive/folder/123', 'aliyun'],
      ['https://www.123pan.com/s/abcd-efgh.html', 'pan123'],
      ['https://www.123pan.cn/s/abcd-efgh', 'pan123'],
      ['https://www.123684.com/s/abcd-efgh', 'pan123'],
      ['https://share.123865.com/123pan/abc', 'pan123'],
      ['https://www.123952.com/s/abcd-efgh', 'pan123'],
      ['https://sub.123912.com/s/abcd-efgh', 'pan123'],
      ['https://123pan.com/s/rootdomain', 'pan123'],
      ['https://pan.xunlei.com/s/VN1234567890', 'xunlei'],
      ['https://yun.139.com/shareweb/#/w/i/12345', 'mcloud'],
      ['https://caiyun.139.com/m/i?12345', 'mcloud'],
      ['https://cloud.189.cn/t/abcDEF123', 'tcloud'],
      ['https://cloud.189.cn/web/share?code=abcDEF', 'tcloud'],
      ['https://drive.uc.cn/s/9876543210abc', 'uc'],
      ['https://www.guangyapan.com/box/share/12345', 'guangya'],
      ['https://wwa.lanzoum.com/iAbCdEf', 'lanzou'],
      ['https://www.lanzoux.com/iXyZ123', 'lanzou'],
      ['https://pan.lanzoui.com/b0123abcd', 'lanzou'],
      ['https://pc.woozooo.com/mydisk.php', 'lanzou']
    ];

    for (const [url, expected] of cases) {
      expect(getPanByUrl(url)?.id, `URL: ${url}`).toBe(expected);
    }
  });

  it('does not match lookalike or spoofed domains', () => {
    expect(getPanByUrl('https://evil123pan.com/s/abc')).toBeUndefined();
    expect(getPanByUrl('https://fake-baidu.com/s/1')).toBeUndefined();
    expect(getPanByUrl('https://pan.baidu.com.evil.com/s/1')).toBeUndefined();
    expect(getPanByUrl('https://evil-lanzoum.com/iabc')).toBeUndefined();
    expect(getPanByUrl('https://lanzoum.com.evil.com/iabc')).toBeUndefined();
    expect(getPanByUrl('not-a-url')).toBeUndefined();
    expect(getPanByUrl('javascript:alert(1)')).toBeUndefined();
  });
});

describe('isHttpUrl', () => {
  it('accepts http and https URLs and rejects other protocols', () => {
    expect(isHttpUrl('https://example.com/file.zip')).toBe(true);
    expect(isHttpUrl('http://127.0.0.1:8080/a.bin')).toBe(true);
    expect(isHttpUrl('ftp://example.com/file.zip')).toBe(false);
    expect(isHttpUrl('file:///C:/Windows/win.ini')).toBe(false);
    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('data:text/plain;base64,SGVsbG8=')).toBe(false);
    expect(isHttpUrl('blob:https://example.com/1234')).toBe(false);
    expect(isHttpUrl('')).toBe(false);
    expect(isHttpUrl('hello world')).toBe(false);
  });
});

describe('detectShareLink', () => {
  it.each([
    ['uc', 'https://drive.uc.cn/s/example', '提取密码：'],
    ['quark', 'https://pan.quark.cn/s/example', '提取口令：'],
    ['aliyun', 'https://www.alipan.com/s/example', '提取码='],
    ['tcloud', 'https://cloud.189.cn/t/example', '访问码：'],
    ['baidu', 'https://pan.baidu.com/s/example', '提取码：'],
    ['mcloud', 'https://yun.139.com/shareweb/#/w/i/example', '访问密码：'],
    ['xunlei', 'https://pan.xunlei.com/s/example', '分享口令：'],
    ['guangya', 'https://www.guangyapan.com/s/example', '提取码：'],
    ['pan123', 'https://www.123pan.com/s/example', '提取码：'],
    ['lanzou', 'https://wwa.lanzoum.com/example', '密码：']
  ])('reads a local share and its access code for %s', (panId, url, label) => {
    expect(detectShareLink(url + ' ' + label + 'A1b2'))
      .toEqual({ kind: 'pan', panId, url, extractCode: 'A1b2' });
  });
  it('does not autofill a second share’s code into the first provider', () => {
    const url = 'https://pan.quark.cn/s/sample';
    expect(detectShareLink(url + '\nhttps://drive.uc.cn/s/example 提取码：A1b2'))
      .toEqual({ kind: 'pan', panId: 'quark', url });
  });
  it('detects all 9 pan share links including domain & path variants with undefined extractCode when absent', () => {
    const shareUrls: Array<[string, PanId]> = [
      ['https://pan.baidu.com/s/1AbCdEfGhIjK', 'baidu'],
      ['https://yun.baidu.com/s/1ZyXwVuTsRqP', 'baidu'],
      ['https://pan.quark.cn/s/a1b2c3d4e5f6', 'quark'],
      ['https://www.alipan.com/s/AbCdEf12345', 'aliyun'],
      ['https://www.aliyundrive.com/s/AbCdEf12345', 'aliyun'],
      ['https://www.123pan.com/s/abcd-efgh.html', 'pan123'],
      ['https://www.123pan.cn/s/abcd-efgh', 'pan123'],
      ['https://www.123684.com/s/abcd-efgh', 'pan123'],
      ['https://www.123865.com/s/abcd-efgh', 'pan123'],
      ['https://www.123952.com/123pan/abcd', 'pan123'],
      ['https://www.123912.com/s/abcd-efgh', 'pan123'],
      ['https://pan.xunlei.com/s/VNabcDEF1234', 'xunlei'],
      ['https://yun.139.com/shareweb/#/w/i/2q3w4e', 'mcloud'],
      ['https://caiyun.139.com/m/i?12345678', 'mcloud'],
      ['https://cloud.189.cn/t/a1b2c3d4e5f6', 'tcloud'],
      ['https://cloud.189.cn/web/share?code=ab12cd', 'tcloud'],
      ['https://drive.uc.cn/s/1122334455aa', 'uc'],
      ['https://www.guangyapan.com/s/998877', 'guangya'],
      ['https://wwa.lanzoum.com/iAbCdEf', 'lanzou'],
      ['https://www.lanzoux.com/b0123456', 'lanzou']
    ];

    for (const [url, panId] of shareUrls) {
      const detected = detectShareLink(url);
      expect(detected, `URL: ${url}`).toEqual({
        kind: 'pan',
        panId,
        url
      });
      if (detected?.kind === 'pan') {
        expect(detected.extractCode).toBeUndefined();
      }
    }
  });

  it('does not treat Tianyi share ?code= as extractCode and reads access code from text', () => {
    expect(
      detectShareLink('https://cloud.189.cn/web/share?code=abcDEF123456（访问码：9k8m）')
    ).toEqual({
      kind: 'pan',
      panId: 'tcloud',
      url: 'https://cloud.189.cn/web/share?code=abcDEF123456',
      extractCode: '9k8m'
    });

    const withoutCode = detectShareLink('https://cloud.189.cn/web/share?code=ab12cd');
    expect(withoutCode).toEqual({
      kind: 'pan',
      panId: 'tcloud',
      url: 'https://cloud.189.cn/web/share?code=ab12cd'
    });
    if (withoutCode?.kind === 'pan') {
      expect(withoutCode.extractCode).toBeUndefined();
    }
  });

  it('extracts URL and extract code from Chinese share copy text', () => {
    const baiduText =
      '通过网盘分享的文件：测试合集.zip\n链接: https://pan.baidu.com/s/1AbCdEfGhIjK，提取码: ab12 复制这段内容后打开百度网盘';
    expect(detectShareLink(baiduText)).toEqual({
      kind: 'pan',
      panId: 'baidu',
      url: 'https://pan.baidu.com/s/1AbCdEfGhIjK',
      extractCode: 'ab12'
    });

    const tcloudText =
      '天翼云盘分享（https://cloud.189.cn/t/ZzYyXx123456）访问码：9k8m！';
    expect(detectShareLink(tcloudText)).toEqual({
      kind: 'pan',
      panId: 'tcloud',
      url: 'https://cloud.189.cn/t/ZzYyXx123456',
      extractCode: '9k8m'
    });

    const pan123Text =
      '分享链接：https://www.123865.com/s/xy12-ab34。密码：Xy78';
    expect(detectShareLink(pan123Text)).toEqual({
      kind: 'pan',
      panId: 'pan123',
      url: 'https://www.123865.com/s/xy12-ab34',
      extractCode: 'Xy78'
    });

    const pwdText = '链接 https://pan.quark.cn/s/abc123456789 pwd=Q1w2';
    expect(detectShareLink(pwdText)).toEqual({
      kind: 'pan',
      panId: 'quark',
      url: 'https://pan.quark.cn/s/abc123456789',
      extractCode: 'Q1w2'
    });

    const lanzouText = '蓝奏云链接：https://wwa.lanzoum.com/iAbCdEf 密码: 12ab';
    expect(detectShareLink(lanzouText)).toEqual({
      kind: 'pan',
      panId: 'lanzou',
      url: 'https://wwa.lanzoum.com/iAbCdEf',
      extractCode: '12ab'
    });
  });

  it('extracts ?pwd= from multi-param query, falls back on empty ?pwd=, and supports SPA hash ?pwd=', () => {
    const multiQuery =
      '链接: https://pan.baidu.com/s/1TestLink?from=1&pwd=ab12&x=2 提取码: txt2';
    expect(detectShareLink(multiQuery)).toEqual({
      kind: 'pan',
      panId: 'baidu',
      url: 'https://pan.baidu.com/s/1TestLink?from=1&pwd=ab12&x=2',
      extractCode: 'ab12'
    });

    const emptyPwd =
      '链接: https://pan.baidu.com/s/1TestLink?pwd= 提取码: fallback1'.replace('fallback1', 'f1a2');
    expect(detectShareLink(emptyPwd)).toEqual({
      kind: 'pan',
      panId: 'baidu',
      url: 'https://pan.baidu.com/s/1TestLink?pwd=',
      extractCode: 'f1a2'
    });

    const spaHash = 'https://yun.139.com/shareweb/#/w/i/2q3w4e?pwd=ab12';
    expect(detectShareLink(spaHash)).toEqual({
      kind: 'pan',
      panId: 'mcloud',
      url: 'https://yun.139.com/shareweb/#/w/i/2q3w4e?pwd=ab12',
      extractCode: 'ab12'
    });
  });

  it('strips trailing Chinese/English punctuation and closing brackets from extracted URLs', () => {
    expect(
      detectShareLink('请看这个文件(https://cdn.example.com/archive.tar.gz)。')
    ).toEqual({
      kind: 'direct',
      url: 'https://cdn.example.com/archive.tar.gz'
    });

    expect(
      detectShareLink('【https://www.123pan.com/s/ab-cd】')
    ).toEqual({
      kind: 'pan',
      panId: 'pan123',
      url: 'https://www.123pan.com/s/ab-cd'
    });
  });

  it('treats spoofed lookalike domains as direct links, never as pan links', () => {
    for (const spoofed of [
      'https://evil123pan.com/s/abcd',
      'https://fake-baidu.com/s/1234',
      'https://pan.baidu.com.evil.com/s/1234'
    ]) {
      expect(detectShareLink(spoofed), spoofed).toEqual({
        kind: 'direct',
        url: spoofed
      });
    }
  });

  it('returns direct link for non-pan http/https URLs', () => {
    expect(
      detectShareLink('下载地址 https://releases.example.org/app-1.0.0.exe')
    ).toEqual({
      kind: 'direct',
      url: 'https://releases.example.org/app-1.0.0.exe'
    });
  });

  it('rejects non-HTTP(S) protocols including nested/wrapped schemes and non-URL inputs', () => {
    expect(detectShareLink('javascript:alert(1)')).toBeNull();
    expect(detectShareLink('javascript:location="https://pan.baidu.com/s/1abc"')).toBeNull();
    expect(detectShareLink('点击 javascript:location="https://pan.baidu.com/s/1abc"')).toBeNull();
    expect(detectShareLink('blob:https://pan.baidu.com/550e8400-e29b-41d4')).toBeNull();
    expect(detectShareLink('打开 blob:https://pan.baidu.com/550e8400-e29b-41d4')).toBeNull();
    expect(detectShareLink('view-source:https://pan.baidu.com/s/1abc')).toBeNull();
    expect(detectShareLink('about:blank')).toBeNull();
    expect(detectShareLink('file:///C:/Users/demo/a.txt')).toBeNull();
    expect(detectShareLink('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(detectShareLink('data:text/plain,https://example.com/a.zip')).toBeNull();
    expect(detectShareLink('ftp://files.example.com/a.zip')).toBeNull();
    expect(detectShareLink('   ')).toBeNull();
    expect(detectShareLink('这里没有任何链接')).toBeNull();
  });
});
