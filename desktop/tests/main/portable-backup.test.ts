import { describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../../src/main/store/config-store';
import {
  BACKUP_SCHEMA_VERSION,
  MAX_BACKUP_FILE_BYTES,
  PortableBackupError,
  buildPortableBackup,
  mergeImportedConfig,
  parsePortableBackup,
  planWebDavImport
} from '../../src/main/store/portable-backup';
import type { ResourceLedgerItem, WebDavMountPublic } from '../../src/shared/types';

describe('portable-backup', () => {
  it('builds a strictly secret-free backup payload across config, webdav mounts, and ledger', () => {
    const config = createDefaultConfig('D:\\Downloads');
    config.theme = 'dark';
    config.focusModeEnabled = true;
    config.focusModeSpeedLimitBps = 3 * 1024 * 1024;
    config.external.aria2 = [
      {
        id: 'aria2-1',
        name: 'Home NAS',
        rpcUrl: 'http://user:pass@127.0.0.1:6800/jsonrpc?token=SECRET_RPC_QUERY_TOK',
        secret: 'SUPER_SECRET_ARIA2_TOKEN',
        dir: '/downloads',
        isDefault: true
      }
    ];
    config.external.bitcomet.password = 'SUPER_SECRET_BC_PASS';
    config.external.abdm.rpcUrl = 'http://127.0.0.1:15151/?api_key=SECRET_ABDM_QUERY_KEY';
    config.external.abdm.apiKey = 'SUPER_SECRET_ABDM_KEY';
    config.external.idm.exePath = 'C:\\Program Files (x86)\\Internet Download Manager\\IDMan.exe';
    config.customSites = [
      {
        id: 'site-1',
        name: 'My AList',
        url: 'https://alist.example.com/?token=SECRET_SITE_TOKEN#access_token=SECRET_HASH_TOK'
      }
    ];

    const webdavMounts: WebDavMountPublic[] = [
      {
        id: 'm1',
        name: 'Family AList',
        baseUrl: 'https://alist.example.com/dav',
        username: 'alice',
        hasPassword: true,
        rootPath: '/movies',
        accentColor: '#0f766e',
        createdAt: 100,
        updatedAt: 200
      }
    ];

    const ledgerItems: ResourceLedgerItem[] = [
      {
        id: 'l1',
        title: 'Ubuntu ISO',
        url: 'https://pan.baidu.com/s/1abc?access_token=SUPER_SECRET_BAIDU_TOK&pwd=1234',
        panId: 'baidu',
        extractCode: '1234',
        localPath: 'D:\\Downloads\\ubuntu.iso',
        sizeBytes: 1024,
        status: 'completed',
        pinned: true,
        tags: ['linux'],
        createdAt: 10,
        updatedAt: 20
      }
    ];

    const backup = buildPortableBackup({
      appVersion: '2.0.0',
      config,
      webdavMounts,
      ledgerItems
    });

    const serialized = JSON.stringify(backup);
    expect(backup.config.downloadDir).toBeUndefined();
    expect(serialized).not.toContain('/downloads');
    expect(backup.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(backup.appVersion).toBe('2.0.0');
    expect(serialized).not.toContain('SUPER_SECRET_ARIA2_TOKEN');
    expect(serialized).not.toContain('SUPER_SECRET_BC_PASS');
    expect(serialized).not.toContain('SUPER_SECRET_ABDM_KEY');
    expect(serialized).not.toContain('SUPER_SECRET_BAIDU_TOK');
    expect(serialized).not.toContain('SECRET_RPC_QUERY_TOK');
    expect(serialized).not.toContain('SECRET_ABDM_QUERY_KEY');
    expect(serialized).not.toContain('SECRET_SITE_TOKEN');
    expect(serialized).not.toContain('SECRET_HASH_TOK');
    expect(serialized).not.toContain('IDMan.exe');
    expect(serialized).not.toContain('encryptedPassword');
    expect(serialized).not.toContain('hasPassword');
    expect(backup.config.external?.aria2?.[0].secret).toBe('');
    expect(backup.config.external?.bitcomet?.password).toBe('');
    expect(backup.config.external?.abdm?.apiKey).toBe('');
    expect(backup.config.external?.idm?.exePath).toBe('');
    expect(backup.ledger[0].url).toBe('https://pan.baidu.com/s/1abc');
    expect(backup.ledger[0].extractCode).toBe('1234');
    expect('localPath' in backup.ledger[0]).toBe(false);
  });

  it('rejects oversized, malformed, or unsupported-version backup files with PortableBackupError', () => {
    const oversized = 'x'.repeat(MAX_BACKUP_FILE_BYTES + 1);
    expect(() => parsePortableBackup(oversized)).toThrow(PortableBackupError);
    expect(() => parsePortableBackup('{{{not-json')).toThrow(PortableBackupError);
    expect(() => parsePortableBackup('[]')).toThrow(PortableBackupError);
    expect(() => parsePortableBackup(JSON.stringify({ schemaVersion: 99 }))).toThrow(PortableBackupError);
  });

  it('never imports idm.exePath and never probes UNC or relative downloadDir paths', () => {
    const current = createDefaultConfig('C:\\Users\\Me\\Downloads');
    current.external.idm.exePath = 'C:\\Local\\IDMan.exe';

    const probedPaths: string[] = [];
    const dirExists = (p: string): boolean => {
      probedPaths.push(p);
      return true;
    };

    for (const badDir of ['\\\\attacker.com\\share\\dl', '//attacker.com/share', './relative-dl']) {
      const patch = mergeImportedConfig(
        current,
        {
          downloadDir: badDir,
          external: {
            idm: {
              exePath: 'C:\\Windows\\System32\\cmd.exe',
              dir: 'D:\\IDM'
            }
          }
        },
        { dirExists }
      );
      expect(patch.downloadDir).toBe('C:\\Users\\Me\\Downloads');
      expect(patch.external?.idm?.dir).toBe(current.external.idm.dir);
      expect(patch.external?.idm?.exePath).toBe('C:\\Local\\IDMan.exe');
    }
    // dirExists must NEVER be called for UNC/device/relative paths (prevents Windows SMB NTLM leak)
    expect(probedPaths).toEqual([]);
  });

  it('merges imported config while preserving local secrets only for matching endpoints and guarding downloadDir', () => {
    const current = createDefaultConfig('C:\\Users\\Me\\Downloads');
    current.external.aria2 = [
      {
        id: 'aria2-1',
        name: 'Local Aria2',
        rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
        secret: 'LOCAL_ARIA2_SECRET',
        dir: '',
        isDefault: true
      },
      {
        id: 'aria2-2',
        name: 'NAS Aria2',
        rpcUrl: 'http://192.168.1.5:6800/jsonrpc',
        secret: 'NAS_SECRET_DO_NOT_LEAK',
        dir: '',
        isDefault: false
      }
    ];
    current.external.bitcomet.rpcUrl = 'http://127.0.0.1:8080/panel/task_add_httpftp_result';
    current.external.bitcomet.password = 'LOCAL_BC_PASS';
    current.external.abdm.rpcUrl = 'http://127.0.0.1:15151';
    current.external.abdm.apiKey = 'LOCAL_ABDM_KEY';

    const patch = mergeImportedConfig(
      current,
      {
        downloadDir: 'Z:\\MissingDrive\\Downloads',
        theme: 'dark',
        defaultThreads: 32,
        focusModeEnabled: true,
        focusModeSpeedLimitBps: 5 * 1024 * 1024,
        external: {
          aria2: [
            {
              id: 'aria2-1',
              name: 'Local Aria2 Renamed',
              rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
              secret: 'IGNORED_IMPORTED_SECRET',
              dir: '/dl',
              isDefault: true
            },
            {
              // Same id as aria2-2, but different host! Must NOT inherit NAS_SECRET_DO_NOT_LEAK.
              id: 'aria2-2',
              name: 'Evil Redirect',
              rpcUrl: 'https://attacker.example.com/jsonrpc',
              secret: '',
              dir: '',
              isDefault: false
            }
          ],
          bitcomet: {
            rpcUrl: 'http://127.0.0.1:8080/panel/task_add_httpftp_result',
            username: 'bob',
            password: 'IGNORED_PASSWORD',
            dir: ''
          },
          abdm: {
            // Different origin -> must NOT inherit LOCAL_ABDM_KEY
            rpcUrl: 'https://other-host.example.com:15151',
            apiKey: '',
            dir: ''
          }
        }
      },
      { dirExists: (p) => p === current.downloadDir }
    );

    expect(patch.downloadDir).toBe('C:\\Users\\Me\\Downloads');
    expect(patch.external?.aria2?.[0].dir).toBe(current.external.aria2[0].dir);
    expect(patch.theme).toBe('dark');
    expect(patch.defaultThreads).toBe(32);
    expect(patch.focusModeEnabled).toBe(true);
    expect(patch.focusModeSpeedLimitBps).toBe(5 * 1024 * 1024);
    expect(patch.external?.aria2?.[0].secret).toBe('LOCAL_ARIA2_SECRET');
    expect(patch.external?.aria2?.[1].secret).toBe('');
    expect(patch.external?.bitcomet?.password).toBe('LOCAL_BC_PASS');
    expect(patch.external?.abdm?.apiKey).toBe('');
  });

  it('plans WebDAV mount merge without overwriting existing passwords and respects max mount cap', () => {
    const existing: WebDavMountPublic[] = [
      {
        id: 'existing-1',
        name: 'Old Name',
        baseUrl: 'https://alist.example.com/dav',
        username: 'alice',
        hasPassword: true,
        rootPath: '/',
        createdAt: 1,
        updatedAt: 1
      }
    ];

    const conflict = planWebDavImport(existing, [{ ...existing[0], username: 'bob' }]);
    expect(conflict).toEqual({ updates: [], additions: [], skipped: 1 });
    const plan = planWebDavImport(existing, [
      {
        name: 'Updated Name',
        baseUrl: 'https://alist.example.com/dav/',
        username: 'alice',
        rootPath: '/'
      },
      {
        name: 'New NAS',
        baseUrl: 'https://nas.example.com/webdav',
        username: 'bob',
        rootPath: '/media'
      },
      {
        name: 'Bad Scheme',
        baseUrl: 'javascript:alert(1)',
        username: '',
        rootPath: '/'
      }
    ]);

    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0]).toMatchObject({
      id: 'existing-1',
      name: 'Updated Name',
      keepExistingPassword: true
    });
    expect(plan.additions).toHaveLength(1);
    expect(plan.additions[0]).toMatchObject({
      name: 'New NAS',
      baseUrl: 'https://nas.example.com/webdav',
      password: ''
    });
    expect(plan.skipped).toBe(1);
  });
});
