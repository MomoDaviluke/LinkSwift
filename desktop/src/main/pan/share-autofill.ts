const MAX_EXTRACT_CODE_LENGTH = 16;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const WHITESPACE_RE = /\s/;

export function sanitizeExtractCode(raw?: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_EXTRACT_CODE_LENGTH) return null;
  if (CONTROL_CHARS_RE.test(trimmed) || WHITESPACE_RE.test(trimmed)) return null;
  return trimmed;
}

export function buildExtractCodeAutofillScript(rawCode: string): string | null {
  const code = sanitizeExtractCode(rawCode);
  if (!code) return null;

  const serializedCode = JSON.stringify(code)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  return `(() => {
  const code = ${serializedCode};
  const shareHintRe = /提取码|访问码|分享密码|提取密码|访问密码|口令|access[-_\\s]?code|extract[-_\\s]?code|share[-_\\s]?pwd|passcode|\\bpwd\\b/i;
  const negativeHintRe = /登录|login|signin|sign-in|账号|account|username|手机|phone|mobile|短信|sms|验证码|captcha|email|邮箱|忘记密码|搜索|查询|search|query/i;
  const loginContainerRe = /密码登录|短信登录|账号登录|手机号登录|邮箱登录|扫码登录|验证码登录|忘记密码|password\\s*login|sms\\s*login|account\\s*login/i;
  const usernameLikeRe = /账号|account|username|手机|phone|mobile|email|邮箱/i;
  const containerSelector = 'form, [role="dialog"], .dialog, .modal, .verify, .pwd, .code, .login, .auth';
  const strictPromptSelector = 'form, [role="dialog"], .dialog, .modal, .verify, .pwd, .code';
  const blockedAutocomplete = new Set([
    'current-password',
    'new-password',
    'one-time-code',
    'username',
    'email',
    'tel'
  ]);
  const ignoredTypes = new Set([
    'hidden',
    'checkbox',
    'radio',
    'file',
    'submit',
    'button',
    'image',
    'reset',
    'color',
    'date',
    'datetime-local',
    'month',
    'range',
    'time',
    'week',
    'email',
    'tel',
    'search'
  ]);

  function isVisible(el) {
    if (!el || el.disabled || el.readOnly) return false;
    const type = String(el.type || 'text').toLowerCase();
    if (ignoredTypes.has(type)) return false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
        return false;
      }
    }
    if (typeof el.getClientRects === 'function') {
      return el.getClientRects().length > 0;
    }
    return true;
  }

  function getHintText(el) {
    const parts = [
      el.getAttribute && el.getAttribute('placeholder'),
      el.getAttribute && el.getAttribute('name'),
      el.getAttribute && el.getAttribute('id'),
      el.getAttribute && el.getAttribute('aria-label'),
      el.placeholder,
      el.name,
      el.id
    ];
    return parts.filter(Boolean).join(' ');
  }

  function getAutocompleteTokens(el) {
    const raw = String((el.getAttribute && el.getAttribute('autocomplete')) || el.autocomplete || '')
      .trim()
      .toLowerCase();
    return raw ? raw.split(/\\s+/) : [];
  }

  function hasBlockedAutocomplete(el) {
    const tokens = getAutocompleteTokens(el);
    return tokens.some((tok) => blockedAutocomplete.has(tok) || tok.startsWith('tel-'));
  }

  function getContainer(el, selector) {
    if (!el || typeof el.closest !== 'function') return null;
    return el.closest(selector);
  }

  function isInsideLoginContainer(el, allInputs) {
    const container = getContainer(el, containerSelector);
    if (!container) return false;
    const text = String(container.textContent || '').slice(0, 800);
    if (loginContainerRe.test(text)) return true;

    const siblings = typeof container.querySelectorAll === 'function'
      ? Array.from(container.querySelectorAll('input'))
      : allInputs.filter((other) => other !== el && getContainer(other, containerSelector) === container);

    let hasUserField = false;
    let hasPwdField = false;
    for (const sib of siblings) {
      const sibType = String(sib.type || 'text').toLowerCase();
      const sibAc = getAutocompleteTokens(sib);
      const sibHint = getHintText(sib);
      if (sibType === 'password' || sibAc.some((t) => t === 'current-password' || t === 'new-password')) {
        hasPwdField = true;
      }
      if (
        sibType === 'email' ||
        sibType === 'tel' ||
        sibAc.some((t) => t === 'username' || t === 'email' || t === 'tel' || t.startsWith('tel-')) ||
        usernameLikeRe.test(sibHint)
      ) {
        hasUserField = true;
      }
    }

    const selfType = String(el.type || 'text').toLowerCase();
    const selfAc = getAutocompleteTokens(el);
    if (selfType === 'password' || selfAc.some((t) => t === 'current-password' || t === 'new-password')) {
      hasPwdField = true;
    }
    return hasUserField && hasPwdField;
  }

  const allInputs = Array.from(document.querySelectorAll('input'));
  const eligible = allInputs.filter((el) => {
    if (!isVisible(el)) return false;
    const role = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
    if (role === 'search') return false;
    if (hasBlockedAutocomplete(el)) return false;
    const hint = getHintText(el);
    if (negativeHintRe.test(hint)) return false;
    if (isInsideLoginContainer(el, allInputs)) return false;
    return true;
  });

  let target = null;
  let bestScore = 0;

  for (const el of eligible) {
    const type = String(el.type || 'text').toLowerCase();
    const hint = getHintText(el);
    let score = 0;

    if (shareHintRe.test(hint)) {
      score = 100;
    } else if (type === 'password') {
      const container = getContainer(el, strictPromptSelector);
      const containerText = String((container && container.textContent) || '').slice(0, 500);
      if (shareHintRe.test(containerText) && !loginContainerRe.test(containerText)) {
        score = 80;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      target = el;
    }
  }

  if (!target) {
    const textLike = eligible.filter((el) => {
      const type = String(el.type || 'text').toLowerCase();
      return type === 'text' || type === '';
    });

    if (textLike.length === 1) {
      const candidate = textLike[0];
      const container = getContainer(candidate, strictPromptSelector);
      const containerText = String((container && container.textContent) || '').slice(0, 500);
      if (container && shareHintRe.test(containerText) && !loginContainerRe.test(containerText)) {
        target = candidate;
      }
    }
  }

  if (!target) {
    return 'not-found';
  }

  const proto = typeof window !== 'undefined' && window.HTMLInputElement
    ? window.HTMLInputElement.prototype
    : null;
  const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
  if (descriptor && typeof descriptor.set === 'function') {
    descriptor.set.call(target, code);
  } else {
    target.value = code;
  }

  const EventCtor = (typeof window !== 'undefined' && window.Event) || (typeof Event === 'function' ? Event : null);
  if (EventCtor && typeof target.dispatchEvent === 'function') {
    target.dispatchEvent(new EventCtor('input', { bubbles: true }));
    target.dispatchEvent(new EventCtor('change', { bubbles: true }));
  }

  if (typeof target.focus === 'function') {
    target.focus();
  }

  return 'filled';
})()`;
}
