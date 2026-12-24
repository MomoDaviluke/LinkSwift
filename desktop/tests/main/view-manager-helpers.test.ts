import { describe, expect, it } from 'vitest';
import { buildBrowserDownloadHeaders } from '../../src/main/pan/view-manager';

describe('buildBrowserDownloadHeaders', () => {
  const cleanUa = 'Mozilla/5.0 Chrome/132.0.0.0 Safari/537.36';

  it('sets Baidu PCS User-Agent and Cookie', () => {
    const headers = buildBrowserDownloadHeaders({
      downloadUrl: 'https://d.pcs.baidu.com/file/abc',
      pageUrl: 'https://pan.baidu.com/disk/main',
      cleanUserAgent: cleanUa,
      cookieHeader: 'BDUSS=xyz'
    });
    expect(headers['User-Agent']).toBe('pan.baidu.com');
    expect(headers.Referer).toBe('https://pan.baidu.com/disk/main');
    expect(headers.Cookie).toBe('BDUSS=xyz');
  });

  it('sets Quark PC User-Agent and Cookie', () => {
    const headers = buildBrowserDownloadHeaders({
      panId: 'quark',
      downloadUrl: 'https://dl-pc-zb.quark.cn/file/abc',
      pageUrl: 'https://pan.quark.cn/list',
      cleanUserAgent: cleanUa,
      cookieHeader: '__puus=secret'
    });
    expect(headers['User-Agent']).toContain('QuarkPC/');
    expect(headers.Cookie).toBe('__puus=secret');
  });

  it('sets UC PC User-Agent', () => {
    const headers = buildBrowserDownloadHeaders({
      downloadUrl: 'https://dl.uc.cn/file/abc',
      pageUrl: 'https://drive.uc.cn/',
      cleanUserAgent: cleanUa
    });
    expect(headers['User-Agent']).toContain('uc-cloud-drive/');
    expect(headers['Sec-Ch-Ua']).toContain('Chromium');
  });

  it('uses an explicit page Referer instead of the Aliyun default', () => {
    const headers = buildBrowserDownloadHeaders({
      panId: 'aliyun',
      downloadUrl: 'https://cn-beijing-data.aliyundrive.net/obj/abc',
      pageUrl: 'https://www.alipan.com/drive/file',
      cleanUserAgent: cleanUa
    });
    expect(headers.Referer).toBe('https://www.alipan.com/drive/file');
  });

  it('adds default Referer for Aliyun when pageUrl is empty', () => {
    const headers = buildBrowserDownloadHeaders({
      panId: 'aliyun',
      downloadUrl: 'https://cn-beijing-data.aliyundrive.net/obj/abc',
      pageUrl: '',
      cleanUserAgent: cleanUa
    });
    expect(headers.Referer).toBe('https://www.alipan.com/');
    expect(headers['User-Agent']).toBe(cleanUa);
  });

  it('sets Accept-Language for Lanzou downloads', () => {
    const headers = buildBrowserDownloadHeaders({
      downloadUrl: 'https://cdn.lanrar.com/file/abc',
      pageUrl: 'https://wwa.lanzoum.com/iAbCdEf',
      cleanUserAgent: cleanUa
    });
    expect(headers['Accept-Language']).toBe('zh-CN,zh;q=0.9');
    expect(headers.Referer).toBe('https://wwa.lanzoum.com/iAbCdEf');
  });
});
