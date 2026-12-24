import { describe, expect, it } from 'vitest';
import {
  LanzouResolver,
  stripJsComments,
  type LanzouHttpClient
} from '../../src/main/pan/lanzou-resolver';

describe('LanzouResolver', () => {
  it('strips JS comments without corrupting http/https URLs inside strings', () => {
    const input = `
      // 'sign':'decoy_line_comment'
      var url = "https://example.com/a//b"; /* 'sign':'decoy_block' */
      var sign = 'real_sign';
    `;
    const stripped = stripJsComments(input);
    expect(stripped).not.toContain('decoy_line_comment');
    expect(stripped).not.toContain('decoy_block');
    expect(stripped).toContain('https://example.com/a//b');
    expect(stripped).toContain("var sign = 'real_sign'");
  });

  it('resolves public single-file share via iframe while ignoring commented-out decoy sign values', async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const client: LanzouHttpClient = async (url, opts) => {
      calls.push({ url, method: opts?.method, body: opts?.body });
      if (url === 'https://wwa.lanzoum.com/iPubFile1') {
        return {
          statusCode: 200,
          url,
          headers: {},
          body: `
            <html>
              <head><title>demo.zip - 蓝奏云</title></head>
              <body>
                <div class="b">demo.zip</div>
                <!-- <iframe src="/fn?decoy"></iframe> -->
                <iframe class="ifr2" name="123" src="/fn?realToken123"></iframe>
              </body>
            </html>
          `
        };
      }
      if (url === 'https://wwa.lanzoum.com/fn?realToken123') {
        return {
          statusCode: 200,
          url,
          headers: {},
          body: `
            <script>
              // var wp_sign = 'wrong_decoy';
              var wp_sign = 'real_wp_sign_999';
              var websignkey = 'key_abc';
              $.ajax({
                type: 'post',
                url: '/ajaxm.php?file=123',
                data: { 'action': 'downprocess', 'websignkey': websignkey, 'sign': wp_sign, 'ves': 1 }
              });
            </script>
          `
        };
      }
      if (url === 'https://wwa.lanzoum.com/ajaxm.php?file=123') {
        expect(opts?.method).toBe('POST');
        expect(opts?.body).toContain('sign=real_wp_sign_999');
        expect(opts?.body).not.toContain('wrong_decoy');
        return {
          statusCode: 200,
          url,
          headers: {},
          body: JSON.stringify({
            zt: 1,
            dom: 'https://developer-oss.lanrar.com',
            url: '?abc=123&sig=xyz',
            inf: 'demo.zip'
          })
        };
      }
      if (url === 'https://developer-oss.lanrar.com/file/?abc=123&sig=xyz') {
        expect(opts?.followRedirects).toBe(false);
        expect(opts?.skipBody).toBe(true);
        return {
          statusCode: 302,
          url,
          headers: {
            location: 'https://cdn-oss.lanrar.com/downloads/demo.zip?token=ok'
          },
          body: ''
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const resolver = new LanzouResolver(client);
    const result = await resolver.resolveShare('https://wwa.lanzoum.com/iPubFile1');

    expect(result.kind).toBe('file');
    expect(result.files).toHaveLength(1);
    expect(result.files[0]).toMatchObject({
      name: 'demo.zip',
      downloadUrl: 'https://cdn-oss.lanrar.com/downloads/demo.zip?token=ok'
    });
    expect(result.files[0].headers?.['Accept-Language']).toBe('zh-CN,zh;q=0.9');
  });

  it('returns password_required for protected single file without password, resolves with correct password, and errors on wrong password', async () => {
    const html = `
      <html>
        <div id="filenajax">secret.7z</div>
        <script>
          function down_p(){
            var pwdload = 1;
            var skdkvip = 'pwd_sign_777';
            $.ajax({
              url: '/ajaxm.php?file=9',
              data: { 'action': 'downprocess', 'sign': skdkvip, 'p': pwd }
            });
          }
        </script>
      </html>
    `;

    const client: LanzouHttpClient = async (url, opts) => {
      if (url === 'https://wwa.lanzoum.com/iSecret1') {
        return { statusCode: 200, url, headers: {}, body: html };
      }
      if (url === 'https://wwa.lanzoum.com/ajaxm.php?file=9') {
        const params = new URLSearchParams(opts?.body ?? '');
        if (params.get('p') !== 'ab12') {
          return {
            statusCode: 200,
            url,
            headers: {},
            body: JSON.stringify({ zt: 0, inf: '密码不正确' })
          };
        }
        return {
          statusCode: 200,
          url,
          headers: {},
          body: JSON.stringify({
            zt: 1,
            dom: 'https://developer-oss.lanrar.com',
            url: '?p=ok',
            inf: 'secret.7z'
          })
        };
      }
      if (url === 'https://developer-oss.lanrar.com/file/?p=ok') {
        return {
          statusCode: 302,
          url,
          headers: { location: 'https://cdn.lanrar.com/secret.7z' },
          body: ''
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const resolver = new LanzouResolver(client);

    const needsPwd = await resolver.resolveShare('https://wwa.lanzoum.com/iSecret1');
    expect(needsPwd.kind).toBe('password_required');
    expect(needsPwd.files).toEqual([]);

    await expect(resolver.resolveShare('https://wwa.lanzoum.com/iSecret1', 'wrong')).rejects.toThrow(
      '密码不正确'
    );

    const ok = await resolver.resolveShare('https://wwa.lanzoum.com/iSecret1', 'ab12');
    expect(ok.kind).toBe('file');
    expect(ok.files[0].downloadUrl).toBe('https://cdn.lanrar.com/secret.7z');
  });

  it('lists multiple files from a folder share via filemoreajax.php', async () => {
    const html = `
      <html>
        <div class="b">工具合集</div>
        <script>
          var ibj = '12345';
          var pgs = 1;
          var t_val = 'tt99';
          var k_val = 'kk88';
          $.ajax({
            url: '/filemoreajax.php?file=555',
            data: { 'lx': 2, 'fid': 555, 'uid': 'u1', 'pg': pgs, 'rep': '0', 't': t_val, 'k': k_val, 'up': 1 }
          });
        </script>
      </html>
    `;

    const client: LanzouHttpClient = async (url, opts) => {
      if (url === 'https://www.lanzoux.com/b0123abcd') {
        return { statusCode: 200, url, headers: {}, body: html };
      }
      if (url === 'https://www.lanzoux.com/filemoreajax.php?file=555') {
        expect(opts?.body).toContain('t=tt99');
        expect(opts?.body).toContain('k=kk88');
        return {
          statusCode: 200,
          url,
          headers: {},
          body: JSON.stringify({
            zt: 1,
            info: 'sucess',
            text: [
              { id: 'iOne1', name_all: 'app-1.zip', size: '12.3 M', time: '2026-01-01' },
              { id: 'iTwo2', name_all: 'app-2.exe', size: '5.6 M', time: '2026-01-02' }
            ]
          })
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const resolver = new LanzouResolver(client);
    const res = await resolver.resolveShare('https://www.lanzoux.com/b0123abcd');

    expect(res.kind).toBe('folder');
    expect(res.title).toBe('工具合集');
    expect(res.files).toEqual([
      {
        id: 'iOne1',
        name: 'app-1.zip',
        sizeText: '12.3 M',
        timeText: '2026-01-01',
        shareUrl: 'https://www.lanzoux.com/iOne1'
      },
      {
        id: 'iTwo2',
        name: 'app-2.exe',
        sizeText: '5.6 M',
        timeText: '2026-01-02',
        shareUrl: 'https://www.lanzoux.com/iTwo2'
      }
    ]);
  });

  it('rejects non-Lanzou URLs to prevent SSRF', async () => {
    const resolver = new LanzouResolver(async () => {
      throw new Error('Should not perform HTTP request');
    });

    await expect(resolver.resolveShare('http://127.0.0.1:8080/secret')).rejects.toThrow(/蓝奏云/);
    await expect(resolver.resolveShare('https://evil-lanzoum.com/iabc')).rejects.toThrow(/蓝奏云/);
    await expect(resolver.resolveDirectLink('javascript:alert(1)')).rejects.toThrow(/蓝奏云/);
  });

  it('returns browser_required when Lanzou responds with an acw_sc__v2 WAF challenge page', async () => {
    const wafHtml = `<html><script>var arg1='1A996A16EB5886530224A3D9F6D2216344B69030';document.cookie='acw_sc__v2='+arg1;</script></html>`;
    const resolver = new LanzouResolver(async (url) => ({
      statusCode: 200,
      url,
      headers: {},
      body: wafHtml
    }));

    const result = await resolver.resolveShare('https://wwa.lanzoum.com/iWafTest1');
    expect(result).toEqual({
      kind: 'browser_required',
      title: '需要内置浏览器校验',
      shareUrl: 'https://wwa.lanzoum.com/iWafTest1',
      files: []
    });
  });
});
