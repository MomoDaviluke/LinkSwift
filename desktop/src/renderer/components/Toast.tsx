import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import type { ToastMessage } from '../../shared/types';

export interface ToastProps {
  toast: ToastMessage | null;
  onAction: (route: 'downloads' | 'settings') => void;
  onDismiss: () => void;
}

export function Toast({ toast, onAction, onDismiss }: ToastProps) {
  if (!toast) {
    return null;
  }

  const Icon =
    toast.level === 'success' ? CheckCircle2 : toast.level === 'error' ? AlertCircle : Info;

  return (
    <div className="toast-pill no-drag" role="status" aria-live="polite" key={toast.id}>
      <span className={`toast-icon ${toast.level}`} aria-hidden="true">
        <Icon size={14} strokeWidth={2.2} />
      </span>
      <span className="toast-text" title={toast.text}>
        {toast.text}
      </span>
      {toast.actionLabel && toast.actionRoute && (
        <button
          type="button"
          className="toast-action"
          onClick={() => {
            onAction(toast.actionRoute!);
            onDismiss();
          }}
        >
          {toast.actionLabel}
        </button>
      )}
      <button
        type="button"
        className="toast-close"
        onClick={onDismiss}
        aria-label="关闭提示"
        title="关闭"
      >
        <X size={12} strokeWidth={2.2} />
      </button>
    </div>
  );
}
