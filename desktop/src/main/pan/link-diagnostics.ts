import type { GmXhrEvent, GmXhrRequestPayload } from './gm-xhr';

export interface LinkTrace {
  operation: string;
  page: 'home' | 'share';
  phase: 'preflight' | 'link';
}

export function parseTrace(value: unknown): LinkTrace | undefined {
  if (!value || typeof value !== 'object') return;
  const { operation, page, phase } = value as Partial<LinkTrace>;
  if (typeof operation !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(operation)) return;
  if (page !== 'home' && page !== 'share') return;
  if (phase !== 'preflight' && phase !== 'link') return;
  return { operation, page, phase };
}

export function requestMode(payload: Pick<GmXhrRequestPayload, 'headers' | 'anonymous'>) {
  if (payload.anonymous) return 'anonymous';
  const key = Object.keys(payload.headers ?? {}).find(k => k.toLowerCase() === 'cookie');
  if (!key) return 'session';
  return String(payload.headers?.[key] ?? '').trim() ? 'explicit' : 'suppressed';
}

export function linkResult(
  event: GmXhrEvent, elapsedMs: number, phase: LinkTrace['phase'],
  mode?: ReturnType<typeof requestMode>
) {
  const body = event.responseJson as {code?: unknown; data?: unknown} | null;
  const raw = body?.code;
  const code = raw === 31001 || raw === '31001' ? 31001
    : raw === 23018 || raw === '23018' ? 23018 : raw === 0 ? 0 : undefined;
  const valid = phase === 'link' ? Array.isArray(body?.data) && body.data.length > 0
    : Boolean((body?.data as {token?: unknown} | undefined)?.token);
  const result = event.type !== 'load' ? event.type
    : code === 31001 ? 'login_required'
    : code === 23018 ? 'restricted'
    : !event.status || event.status >= 400 ? 'http_error'
    : code === 0 && valid ? 'ok'
    : raw === undefined || code === 0 ? 'invalid_response' : 'rejected';
  return { result, mode, http: event.status, code, elapsedMs: Math.round(elapsedMs) };
}
