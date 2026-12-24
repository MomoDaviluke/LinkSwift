import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  buildExtractCodeAutofillScript,
  sanitizeExtractCode
} from '../../src/main/pan/share-autofill';

interface MockContainer {
  textContent: string;
  querySelectorAll?: (selector: string) => MockInput[];
}

interface MockInput {
  type: string;
  placeholder: string;
  name: string;
  id: string;
  autocomplete: string;
  maxLength: number;
  disabled: boolean;
  readOnly: boolean;
  value: string;
  attrs: Record<string, string>;
  visible: boolean;
  containerText?: string;
  container?: MockContainer | null;
  containerMatchesStrict?: boolean;
  dispatchedEvents: Array<{ type: string; bubbles?: boolean }>;
  focused: boolean;
  getAttribute(key: string): string | null;
  getClientRects(): unknown[];
  closest(selector?: string): MockContainer | null;
  dispatchEvent(ev: { type: string; bubbles?: boolean }): boolean;
  focus(): void;
}

function createMockInput(overrides: Partial<MockInput> = {}): MockInput {
  const input: MockInput = {
    type: 'text',
    placeholder: '',
    name: '',
    id: '',
    autocomplete: '',
    maxLength: -1,
    disabled: false,
    readOnly: false,
    value: '',
    attrs: {},
    visible: true,
    containerText: '',
    container: undefined,
    containerMatchesStrict: true,
    dispatchedEvents: [],
    focused: false,
    getAttribute(key: string) {
      return this.attrs[key] ?? null;
    },
    getClientRects() {
      return this.visible ? [{}] : [];
    },
    closest(selector?: string) {
      if (this.container !== undefined) {
        if (selector && !this.containerMatchesStrict && !selector.includes('.login')) {
          return null;
        }
        return this.container;
      }
      if (!this.containerText) return null;
      if (selector && !this.containerMatchesStrict && !selector.includes('.login')) {
        return null;
      }
      return { textContent: this.containerText };
    },
    dispatchEvent(ev: { type: string; bubbles?: boolean }) {
      this.dispatchedEvents.push(ev);
      return true;
    },
    focus() {
      this.focused = true;
    },
    ...overrides
  };
  return input;
}

function runInMockDom(script: string, inputs: MockInput[]) {
  const nativeSetter = vi.fn(function (this: MockInput, v: string) {
    this.value = v;
  });

  function MockHTMLInputElement() {}
  Object.defineProperty(MockHTMLInputElement.prototype, 'value', {
    configurable: true,
    set: nativeSetter,
    get(this: MockInput) {
      return this.value;
    }
  });

  class MockEvent {
    type: string;
    bubbles?: boolean;
    constructor(type: string, init?: { bubbles?: boolean }) {
      this.type = type;
      this.bubbles = init?.bubbles;
    }
  }

  const context = {
    window: {
      HTMLInputElement: MockHTMLInputElement,
      Event: MockEvent,
      getComputedStyle: (el: MockInput) => ({
        display: el.visible ? 'block' : 'none',
        visibility: el.visible ? 'visible' : 'hidden',
        opacity: el.visible ? '1' : '0'
      })
    },
    document: {
      querySelectorAll: (selector: string) => (selector === 'input' ? inputs : [])
    },
    Event: MockEvent
  };

  const result = vm.runInNewContext(script, context);
  return { result, nativeSetter };
}

describe('sanitizeExtractCode', () => {
  it('trims outer spaces and accepts clean codes up to 16 chars', () => {
    expect(sanitizeExtractCode('  ab12  ')).toBe('ab12');
    expect(sanitizeExtractCode('\nab12\r\n')).toBe('ab12');
    expect(sanitizeExtractCode('a'.repeat(16))).toBe('a'.repeat(16));
  });

  it('rejects empty, control characters, internal whitespace/newlines, and overly long codes', () => {
    expect(sanitizeExtractCode()).toBeNull();
    expect(sanitizeExtractCode('')).toBeNull();
    expect(sanitizeExtractCode('   ')).toBeNull();
    expect(sanitizeExtractCode('\u0000\u0001')).toBeNull();
    expect(sanitizeExtractCode('\u0000ab12')).toBeNull();
    expect(sanitizeExtractCode('ab\u000712')).toBeNull();
    expect(sanitizeExtractCode('ab\u001f12')).toBeNull();
    expect(sanitizeExtractCode('\u0000ab\u000712\u001f')).toBeNull();
    expect(sanitizeExtractCode('ab cd')).toBeNull();
    expect(sanitizeExtractCode('ab\ncd')).toBeNull();
    expect(sanitizeExtractCode('ab\tcd')).toBeNull();
    expect(sanitizeExtractCode('ab\rcd')).toBeNull();
    expect(sanitizeExtractCode('a'.repeat(17))).toBeNull();
  });
});

describe('buildExtractCodeAutofillScript', () => {
  it('returns null for invalid codes', () => {
    expect(buildExtractCodeAutofillScript('')).toBeNull();
    expect(buildExtractCodeAutofillScript('bad code')).toBeNull();
    expect(buildExtractCodeAutofillScript('12345678901234567')).toBeNull();
  });

  it('produces valid JS and safely escapes quotes and backslashes', () => {
    const trickyCode = `a'b"c\\d</s`;
    const script = buildExtractCodeAutofillScript(trickyCode);
    expect(script).toBeTruthy();
    expect(() => new vm.Script(script!)).not.toThrow();

    const target = createMockInput({ placeholder: '请输入提取码' });
    const { result, nativeSetter } = runInMockDom(script!, [target]);
    expect(result).toBe('filled');
    expect(nativeSetter).toHaveBeenCalledTimes(1);
    expect(target.value).toBe(trickyCode);
    expect(target.focused).toBe(true);
    expect(target.dispatchedEvents).toEqual([
      expect.objectContaining({ type: 'input', bubbles: true }),
      expect.objectContaining({ type: 'change', bubbles: true })
    ]);
  });

  it('prefers extraction-code hint over generic password and search inputs', () => {
    const searchInput = createMockInput({ type: 'search', placeholder: '搜索文件' });
    const passwordInput = createMockInput({ type: 'password', placeholder: '登录密码' });
    const codeInput = createMockInput({ name: 'accessCode', placeholder: '提取码' });

    const script = buildExtractCodeAutofillScript('q7w8')!;
    const { result } = runInMockDom(script, [searchInput, passwordInput, codeInput]);
    expect(result).toBe('filled');
    expect(codeInput.value).toBe('q7w8');
    expect(passwordInput.value).toBe('');
    expect(searchInput.value).toBe('');
  });

  it('supports a single short text input inside a share prompt', () => {
    const singleShort = createMockInput({
      type: 'text',
      maxLength: 4,
      containerText: '请输入访问码以查看文件'
    });
    const script = buildExtractCodeAutofillScript('9k2m')!;
    const { result } = runInMockDom(script, [singleShort]);
    expect(result).toBe('filled');
    expect(singleShort.value).toBe('9k2m');
  });

  it('returns not-found when only hidden, disabled, readonly, or search inputs exist', () => {
    const inputs = [
      createMockInput({ placeholder: '提取码', visible: false }),
      createMockInput({ placeholder: '提取码', disabled: true }),
      createMockInput({ placeholder: '提取码', readOnly: true }),
      createMockInput({ type: 'search', placeholder: '搜索网盘' })
    ];
    const script = buildExtractCodeAutofillScript('1234')!;
    const { result } = runInMockDom(script, inputs);
    expect(result).toBe('not-found');
    expect(inputs.every((i) => i.value === '')).toBe(true);
  });

  it('fills genuine share access-password inputs', () => {
    const accessPwd = createMockInput({ placeholder: '请输入访问密码' });
    const script = buildExtractCodeAutofillScript('m8n9')!;
    const { result } = runInMockDom(script, [accessPwd]);
    expect(result).toBe('filled');
    expect(accessPwd.value).toBe('m8n9');
  });

  it('never autofills login passwords, SMS/captcha codes, phone numbers, or auth forms', () => {
    const script = buildExtractCodeAutofillScript('ab12')!;

    // Login password input
    const loginPwd = createMockInput({ type: 'password', placeholder: '登录密码' });
    expect(runInMockDom(script, [loginPwd]).result).toBe('not-found');
    expect(loginPwd.value).toBe('');

    // SMS / captcha code with name="code"
    const smsCode = createMockInput({ name: 'code', placeholder: '短信验证码' });
    expect(runInMockDom(script, [smsCode]).result).toBe('not-found');
    expect(smsCode.value).toBe('');

    // Bare name="code" without share wording
    const bareCode = createMockInput({ name: 'code' });
    expect(runInMockDom(script, [bareCode]).result).toBe('not-found');
    expect(bareCode.value).toBe('');

    // Phone input inside login form
    const phoneInLogin = createMockInput({
      type: 'tel',
      maxLength: 11,
      containerText: '密码登录 忘记密码'
    });
    expect(runInMockDom(script, [phoneInLogin]).result).toBe('not-found');
    expect(phoneInLogin.value).toBe('');

    // current-password / one-time-code autocomplete
    const acPwd = createMockInput({
      type: 'password',
      placeholder: '请输入提取码',
      attrs: { autocomplete: 'current-password' }
    });
    const acOtp = createMockInput({
      type: 'text',
      placeholder: '请输入访问码',
      attrs: { autocomplete: 'one-time-code' }
    });
    expect(runInMockDom(script, [acPwd, acOtp]).result).toBe('not-found');
    expect(acPwd.value).toBe('');
    expect(acOtp.value).toBe('');

    // Sibling username + password inside shared login form container
    const loginForm: MockContainer = { textContent: '欢迎回来' };
    const userField = createMockInput({
      type: 'text',
      placeholder: '请输入手机号',
      container: loginForm
    });
    const pwdField = createMockInput({
      type: 'password',
      placeholder: '密码',
      container: loginForm
    });
    loginForm.querySelectorAll = () => [userField, pwdField];
    expect(runInMockDom(script, [userField, pwdField]).result).toBe('not-found');
    expect(pwdField.value).toBe('');

    // Bare password input with no share context
    const barePwd = createMockInput({ type: 'password' });
    expect(runInMockDom(script, [barePwd]).result).toBe('not-found');
    expect(barePwd.value).toBe('');

    // Short text input without strict prompt container
    const mainOnly = createMockInput({
      type: 'text',
      maxLength: 4,
      containerText: '请输入访问码',
      containerMatchesStrict: false
    });
    expect(runInMockDom(script, [mainOnly]).result).toBe('not-found');
    expect(mainOnly.value).toBe('');
  });
});
