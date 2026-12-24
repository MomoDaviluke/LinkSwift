import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  HardDrive,
  Loader2,
  Trash2,
  Wifi,
  X,
  XCircle
} from 'lucide-react';
import type {
  WebDavMountInput,
  WebDavMountPublic,
  WebDavTestResult
} from '../../shared/types';
import { validateWebDavDraft } from '../nativeDriveHelpers';

export interface WebDavMountModalProps {
  open: boolean;
  mount: WebDavMountPublic | null;
  onClose: () => void;
  onTest: (input: WebDavMountInput) => Promise<WebDavTestResult>;
  onSave: (input: WebDavMountInput) => Promise<WebDavMountPublic | null>;
  onRemove?: (id: string) => Promise<boolean>;
}

export function WebDavMountModal({
  open,
  mount,
  onClose,
  onTest,
  onSave,
  onRemove
}: WebDavMountModalProps) {
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [rootPath, setRootPath] = useState('/');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<WebDavTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    reqSeqRef.current += 1;
    setName(mount?.name ?? '');
    setBaseUrl(mount?.baseUrl ?? '');
    setRootPath(mount?.rootPath ?? '/');
    setUsername(mount?.username ?? '');
    setPassword('');
    setValidationError(null);
    setTestResult(null);
    setTesting(false);
    setSaving(false);
    setRemoving(false);
    setConfirmDelete(false);
    const timer = window.setTimeout(() => {
      nameInputRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [open, mount]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!saving && !removing) {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [open, onClose, saving, removing]);

  const editingOrigin = useMemo(() => {
    if (!mount?.baseUrl) return undefined;
    try {
      return new URL(mount.baseUrl).origin;
    } catch {
      return undefined;
    }
  }, [mount?.baseUrl]);

  const currentOrigin = useMemo(() => {
    const trimmed = baseUrl.trim();
    if (!trimmed) return null;
    try {
      return new URL(trimmed).origin;
    } catch {
      return null;
    }
  }, [baseUrl]);

  const originChanged = Boolean(
    mount && mount.hasPassword && editingOrigin && currentOrigin && currentOrigin !== editingOrigin
  );
  const keepExistingPassword = Boolean(
    mount && mount.hasPassword && password.length === 0 && !originChanged
  );

  if (!open) {
    return null;
  }

  const invalidateTest = () => {
    reqSeqRef.current += 1;
    setTesting(false);
    if (testResult) setTestResult(null);
    if (validationError) setValidationError(null);
  };

  const buildPayload = (): WebDavMountInput => ({
    ...(mount ? { id: mount.id } : {}),
    name: name.trim(),
    baseUrl: baseUrl.trim(),
    rootPath: rootPath.trim() || '/',
    username: username.trim(),
    ...(keepExistingPassword ? { keepExistingPassword: true } : { password })
  });

  const validateCurrent = (): string | null =>
    validateWebDavDraft({
      name,
      baseUrl,
      rootPath,
      username,
      password,
      editingOrigin,
      hasExistingPassword: mount?.hasPassword
    });

  const handleTest = async () => {
    if (testing || saving || removing) return;
    const err = validateCurrent();
    if (err) {
      setValidationError(err);
      setTestResult(null);
      return;
    }
    setValidationError(null);
    setTestResult(null);
    setTesting(true);
    const seq = ++reqSeqRef.current;
    try {
      const result = await onTest(buildPayload());
      if (!mountedRef.current || reqSeqRef.current !== seq) return;
      setTestResult(result);
    } catch (e) {
      if (!mountedRef.current || reqSeqRef.current !== seq) return;
      setTestResult({
        ok: false,
        message: e instanceof Error ? e.message : '测试连接失败'
      });
    } finally {
      if (mountedRef.current && reqSeqRef.current === seq) {
        setTesting(false);
      }
    }
  };

  const handleSave = async () => {
    if (saving || removing) return;
    setTesting(false);
    const err = validateCurrent();
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    setSaving(true);
    const seq = ++reqSeqRef.current;
    try {
      const saved = await onSave(buildPayload());
      if (!mountedRef.current || reqSeqRef.current !== seq) return;
      if (saved) {
        onClose();
      }
    } finally {
      if (mountedRef.current && reqSeqRef.current === seq) {
        setSaving(false);
      }
    }
  };

  const handleDelete = async () => {
    if (!mount || !onRemove || removing) return;
    setTesting(false);
    setRemoving(true);
    const seq = ++reqSeqRef.current;
    try {
      const ok = await onRemove(mount.id);
      if (!mountedRef.current || reqSeqRef.current !== seq) return;
      if (ok) {
        onClose();
      }
    } finally {
      if (mountedRef.current && reqSeqRef.current === seq) {
        setRemoving(false);
      }
    }
  };

  const busy = testing || saving || removing;

  return (
    <div
      className="webdav-modal-backdrop"
      role="presentation"
      onClick={() => {
        if (!saving && !removing) onClose();
      }}
    >
      <div
        className="webdav-modal"
        role="dialog"
        aria-modal="true"
        aria-label={mount ? '编辑 WebDAV 挂载' : '添加 WebDAV / AList 挂载'}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="webdav-modal-head">
          <div className="webdav-modal-title">
            <span className="webdav-modal-icon" aria-hidden="true">
              <HardDrive size={16} strokeWidth={2.1} />
            </span>
            <div>
              <h3>{mount ? '编辑 WebDAV 挂载' : '添加 WebDAV / AList 挂载'}</h3>
              <p>支持 OpenList / AList / 群晖 / 威联通等标准 WebDAV 服务，凭据仅在主进程加密保管</p>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn compact-xs"
            onClick={onClose}
            disabled={saving || removing}
            aria-label="关闭弹窗"
          >
            <X size={14} />
          </button>
        </div>

        <form
          className="webdav-modal-body"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSave();
          }}
        >
          <div className="form-grid-2">
            <label className="field-group">
              <span className="field-label">挂载名称</span>
              <input
                ref={nameInputRef}
                type="text"
                className="text-input"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  invalidateTest();
                }}
                placeholder="例如：家庭 OpenList / NAS"
                maxLength={48}
                autoComplete="off"
              />
            </label>

            <label className="field-group">
              <span className="field-label">根目录路径</span>
              <input
                type="text"
                className="text-input mono"
                value={rootPath}
                onChange={(e) => {
                  setRootPath(e.target.value);
                  invalidateTest();
                }}
                placeholder="/"
                autoComplete="off"
              />
            </label>
          </div>

          <label className="field-group">
            <span className="field-label">服务器地址</span>
            <input
              type="text"
              className="text-input mono"
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                invalidateTest();
              }}
              placeholder="https://alist.example.com/dav"
              autoComplete="off"
            />
          </label>

          <div className="form-grid-2">
            <label className="field-group">
              <span className="field-label">用户名（可选）</span>
              <input
                type="text"
                className="text-input"
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  invalidateTest();
                }}
                placeholder="admin"
                autoComplete="off"
              />
            </label>

            <label className="field-group">
              <span className="field-label">
                <span>密码（只写不回显）</span>
              </span>
              <input
                type="password"
                className="text-input"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  invalidateTest();
                }}
                placeholder={
                  mount?.hasPassword
                    ? originChanged
                      ? '请重新输入密码'
                      : '留空则保持已保存密码'
                    : '输入访问密码（可选）'
                }
                autoComplete="new-password"
              />
            </label>
          </div>

          {mount?.hasPassword && (
            <div className={`webdav-secret-hint${originChanged ? ' warn' : ''}`}>
              {originChanged
                ? '检测到服务器地址已变更：出于安全考虑，请重新输入密码。'
                : '已安全保存原密码（不会在界面中回显），留空保存将保留原密码。'}
            </div>
          )}

          {validationError && (
            <div className="test-result fail" role="alert">
              <XCircle size={14} />
              <span>{validationError}</span>
            </div>
          )}

          {testResult && (
            <div className={`test-result ${testResult.ok ? 'ok' : 'fail'}`} role="status">
              {testResult.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
              <span>{testResult.message}</span>
            </div>
          )}

          <div className="webdav-modal-foot">
            <div className="webdav-modal-foot-left">
              {mount && onRemove && !confirmDelete && (
                <button
                  type="button"
                  className="btn-soft danger-soft"
                  onClick={() => setConfirmDelete(true)}
                  disabled={busy}
                >
                  <Trash2 size={13} />
                  <span>删除挂载</span>
                </button>
              )}
              {mount && onRemove && confirmDelete && (
                <div className="webdav-delete-confirm">
                  <span>确认移除？</span>
                  <button
                    type="button"
                    className="btn-xs danger"
                    onClick={() => void handleDelete()}
                    disabled={removing}
                  >
                    {removing ? '移除中…' : '确认删除'}
                  </button>
                  <button
                    type="button"
                    className="btn-xs"
                    onClick={() => setConfirmDelete(false)}
                    disabled={removing}
                  >
                    取消
                  </button>
                </div>
              )}
            </div>

            <div className="webdav-modal-foot-right">
              <button
                type="button"
                className="btn-soft"
                onClick={() => void handleTest()}
                disabled={busy}
              >
                {testing ? (
                  <Loader2 size={13} className="spin-loop" />
                ) : (
                  <Wifi size={13} />
                )}
                <span>{testing ? '测试中…' : '测试连接'}</span>
              </button>
              <button
                type="button"
                className="btn-soft"
                onClick={onClose}
                disabled={saving || removing}
              >
                取消
              </button>
              <button type="submit" className="btn-cta" disabled={saving || removing}>
                {saving && <Loader2 size={13} className="spin-loop" />}
                <span>{saving ? '保存中…' : '保存挂载'}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
