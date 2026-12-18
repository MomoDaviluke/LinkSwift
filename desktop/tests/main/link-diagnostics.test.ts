import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { DownloadLog } from '../../src/main/download/download-log';
import { linkResult, parseTrace, requestMode } from '../../src/main/pan/link-diagnostics';

const script = readFileSync('../（改）网盘直链下载助手.user.js', 'utf8');
const methods = script.slice(script.indexOf('async getSocialToken('), script.indexOf('getSelectedList() {', script.indexOf('async getSocialToken(')));

it('distinguishes personal preflight and link rejection on the actual bundled script path', async () => {
  const post = vi.fn().mockResolvedValueOnce({code:31001})
    .mockResolvedValueOnce({code:0,data:{token:'fixture'}}).mockResolvedValueOnce({code:31001});
  const pan = runInNewContext('({' + methods + '})', {
    base: { post, getValue: () => null, setValue: vi.fn() }, document: {cookie:''},
    config: {$quark:{api:{ua:{}}}}, temp:{page:'home'}, crypto:{randomUUID}
  });
  pan.getSelectedList = () => [{file:true, fid:'test'}];
  await expect(pan.getLink()).rejects.toThrow(/前置校验.*31001/);
  await expect(pan.getLink()).rejects.toThrow(/个人盘.*31001/);
  expect(post.mock.calls[1][6].operation).toBe(post.mock.calls[2][6].operation);
  expect(post.mock.calls[0][6].operation).not.toBe(post.mock.calls[1][6].operation);
});

it('records only allowed fields before enqueue, including timeout and restrictions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ls-link-'));
  try {
    const log = new DownloadLog(dir);
    const operation = randomUUID();
    const trace = parseTrace({ operation, page:'share', phase:'link', extra:'private' })!;
    expect(parseTrace({ ...trace, operation:'private' })).toBeUndefined();
    expect(parseTrace({ ...trace, phase:'private' })).toBeUndefined();
    for (const code of [31001,23018,0,123456789]) {
      log.link(trace, linkResult({type:'load', status:200, requestId:'private',
        responseJson:{code,data:[{}],message:'private'}}, 25, trace.phase));
    }
    log.link(trace, linkResult({type:'timeout', requestId:'private', error:'private'}, 100, trace.phase));
    await log.flush();
    const raw = readFileSync(join(dir,'download.jsonl'),'utf8');
    expect(raw).not.toMatch(/private|123456789/);
    const rows = raw.trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(r => r.result)).toEqual(['login_required','restricted','ok','rejected','timeout']);
    expect(rows[0]).toMatchObject({operation,page:'share',phase:'link',http:200,code:31001});
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

it('reports share rejection separately even when the preflight failed', async () => {
  const post = vi.fn().mockResolvedValueOnce({code:31001})
    .mockResolvedValueOnce({response:{code:31001}});
  const pan = runInNewContext('({' + methods + '})', {
    base:{post,getValue:vi.fn(),standCookies:vi.fn()}, temp:{page:'share'},
    unsafeWindow:{},location:{pathname:'/s/example'},document:{cookie:''},
    config:{$quark:{api:{ua:{}}}},crypto:{randomUUID}
  });
  pan.getSelectedList = () => [{file:true}];
  await expect(pan.getLink()).rejects.toThrow(/分享页.*31001/);
  expect(post.mock.calls.map(call => call[6].phase)).toEqual(['preflight','link']);
  expect(post.mock.calls[0][6].operation).toBe(post.mock.calls[1][6].operation);
});

it('carries a successful lookup ID to the enhanced download options outside request headers and body', async () => {
  const post = vi.fn().mockResolvedValueOnce({code:0,data:{token:'fixture'}})
    .mockResolvedValueOnce({code:0,data:[{file:true}]});
  const temp = {page:'home', mode:'test', files:[] as unknown[]};
  const pan = runInNewContext('({' + methods + '})', {
    base:{post,getValue:vi.fn(),setValue:vi.fn(),sleep:vi.fn(),showMainDialog:vi.fn()},
    temp, document:{cookie:''}, $doc:{find:()=>({html:vi.fn()})}, download:{generateDOM:vi.fn()},
    config:{$quark:{api:{ua:{}}},base:{dom:{method:{test:{}}}}},crypto:{randomUUID}
  });
  pan.getSelectedList = () => [{file:true}];
  await pan.getLink();
  const trace = parseTrace((temp.files[1] as {linkTrace:unknown}).linkTrace)!;
  expect(trace.operation).toBe(post.mock.calls[0][6].operation);
  expect(trace.operation).toBe(post.mock.calls[1][6].operation);
  for (const call of post.mock.calls) expect(JSON.stringify(call.slice(0,3))).not.toContain(trace.operation);
});

it('distinguishes absent, empty, explicit and anonymous request modes without storing values', () => {
  expect(requestMode({})).toBe('session');
  expect(requestMode({headers:{Cookie:''}})).toBe('suppressed');
  expect(requestMode({headers:{cookie:'private'}})).toBe('explicit');
  expect(requestMode({anonymous:true})).toBe('anonymous');
});
