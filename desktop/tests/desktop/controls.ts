import type { DesktopApi } from '../../src/shared/types';

declare global {
  interface Window { linkswift: DesktopApi }
}

// This function runs in the sandboxed shell. All mutations go through actual React
// controls. The read-only download:list IPC is used to correlate task IDs/progress.
export async function exercise(stage: string, origin: string, soakSeconds = 0) {
  const api = window.linkswift;
  const wait = async <T>(what: string, read: () => T | Promise<T>) => {
    const until = Date.now() + 12_000;
    while (Date.now() < until) {
      const value = await read();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    const states = [...document.querySelectorAll('.task-card')]
      .map(row => row.querySelector('.status-chip')?.textContent);
    throw new Error('Timed out: ' + what + ' (' + states.join(', ') + ')');
  };
  const button = (name: string, root: ParentNode = document) =>
    [...root.querySelectorAll('button')].find(b =>
      b.textContent?.trim() === name && !b.disabled && b.getClientRects().length
    );
  const card = (filename: string) => [...document.querySelectorAll('.task-card')]
    .find(row => row.querySelector('.task-filename')?.textContent === filename);
  const rowWith = (filename: string, label: string) =>
    wait(filename + ' → ' + label, () => {
      const row = card(filename);
      return row?.querySelector('.status-chip')?.textContent === label ? row : undefined;
    });
  const selectTab = async (label: string) => {
    const tab = [...document.querySelectorAll<HTMLButtonElement>('button[role=tab]')]
      .find(node => node.querySelector('span')?.textContent === label)!;
    tab.click();
    await wait('筛选 ' + label, () => tab.getAttribute('aria-selected') === 'true');
  };
  const fill = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const create = async (file: string) => {
    (await wait('新建直链', () => button('新建直链'))).click();
    fill(await wait('URL field', () => document.querySelector<HTMLInputElement>('#ls-new-url')), origin + '/' + file);
    fill(document.querySelector<HTMLInputElement>('#ls-new-threads')!, '2');
    (await wait('高速引擎下载', () => button('高速引擎下载'))).click();
  };
  const completed = async (file: string) => {
    const row = await rowWith(file, '已完成');
    if (row.querySelector('.task-pct')?.textContent !== '100.0%' || !button('打开文件', row)) {
      throw new Error(file + ': missing progress or completion action');
    }
  };
  await wait('默认进入聚合工作台', () => document.querySelector('.hub-view'));
  const bootStats = await api.pan.getRuntimeStats();
  if (bootStats.liveViewCount !== 0) {
    throw new Error('Expected 0 live pan views on Hub cold start, got ' + bootStats.liveViewCount);
  }
  const downloadsBtn = await wait('下载中心按钮', () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="打开下载中心"]')
  );
  downloadsBtn.click();
  const density = (name: string) => document.querySelector<HTMLButtonElement>('[data-density-option="' + name + '"]');
  await wait('进入下载中心', () => density('standard') && !density('standard')!.disabled);
  await wait('列表密度', () => density(stage === 'pause' ? 'standard' : 'compact')?.getAttribute('aria-pressed') === 'true');
  if (stage === 'pause') {
    density('compact')!.click();
    await wait('保存紧凑模式', async () => (await api.app.getConfig()).downloadDensity === 'compact');
  }
  const files = ['resume.bin', 'expiring.bin'];
  const removeFromRow = async (file: string) => {
    const remove = button('删除', card(file)!.querySelector('.task-quick')!);
    if (!remove) throw new Error('Missing visible delete action for ' + file);
    const original = window.confirm;
    const exists = async () => (await api.download.list()).some(t => t.filename === file);
    try {
      let prompt = '';
      window.confirm = message => { prompt = String(message); return false; };
      remove.click();
      if (!prompt.includes(file) || !await exists()) throw new Error('Unsafe deletion: ' + file);
      window.confirm = () => true;
      remove.click();
      await wait('移除 ' + file, async () => !card(file) && !await exists());
    } finally {
      window.confirm = original;
    }
  };
  if (stage === 'pause') {
    await create('discard.bin');
    await rowWith('discard.bin', '下载中');
    await wait('已写入部分数据', async () => (await api.download.list()).some(t =>
      t.filename === 'discard.bin' && t.downloadedBytes > 0));
    await removeFromRow('discard.bin');
    for (const file of files) {
      await create(file);
      const row = await rowWith(file, '下载中');
      await wait(file + ' partial data', async () => {
        const task = (await api.download.list()).find(t => t.filename === file);
        return task?.downloadedBytes === 512 * 1024 &&
          row.querySelector('.task-pct')?.textContent === '12.5%';
      });
      button('暂停', row)!.click();
      await rowWith(file, '已暂停');
    }
    return;
  }

  const search = document.querySelector<HTMLInputElement>('[aria-label="搜索任务"]')!;
  fill(search,'RESUME');
  await wait('按文件名筛选', () => card(files[0]) && !card(files[1]));
  fill(search, '');
  await wait('清除搜索', () => card(files[1]));
  const toggle = card(files[0])!.querySelector<HTMLButtonElement>('.details-toggle')!;
  toggle.click();
  await wait('详情', () => card(files[0])!.querySelector('.transfer-details'));
  toggle.click();
  density('standard')!.click();
  await wait('恢复标准模式', () => density('standard')!.getAttribute('aria-pressed') === 'true');
  for (const file of files) {
    const row = await rowWith(file, '已暂停');
    if (row.querySelector('.task-pct')?.textContent !== '12.5%') throw new Error('Lost progress: ' + file);
    button('继续', row)!.click();
    if (file === 'expiring.bin') {
      await rowWith(file, '链接已过期');
      await selectTab('异常');
      if (card('resume.bin')) throw new Error('Completed task still in issue filter');
      const expired = await rowWith(file, '链接已过期');
      if (!expired.querySelector('.task-callout.expired')?.textContent?.includes('410')) {
        throw new Error('Missing expiry information');
      }
      fill(expired.querySelector<HTMLInputElement>('.renew-row input')!, origin + '/renewed.bin');
      (await wait('更新直链续传', () => button('更新直链续传', expired))).click();
      await selectTab('全部');
    }
    await completed(file);
  }

  await create('keep.bin');
  if (soakSeconds) {
    await rowWith('keep.bin', '下载中');
    const deadline = Date.now() + soakSeconds * 2000;
    while (Date.now() < deadline && card('keep.bin')?.getAttribute('data-status') === 'downloading') {
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
  await completed('keep.bin');
  const originalConfirm = window.confirm;
  try {
    let question = '';
    window.confirm = text => { question = String(text); return false; };
    button('清空全部已完成记录')!.click();
    if (!question.includes('3 条') || !question.includes('保留') ||
        (await api.download.list()).filter(t => t.status === 'completed').length !== 3) {
      throw new Error('Clear history must confirm the full count and preserve local files');
    }
  } finally { window.confirm = originalConfirm; }
  await removeFromRow('keep.bin');
  await create('retry.bin');
  const failed = await rowWith('retry.bin', '下载异常');
  if (!failed.querySelector('.task-callout.error')?.textContent?.includes('404')) {
    throw new Error('Missing error details');
  }
  const retryId = (await api.download.list()).find(t => t.filename === 'retry.bin')!.id;
  button('重试', failed)!.click();
  await completed('retry.bin');
  if (!(await api.download.list()).some(task => task.id === retryId && task.status === 'completed')) {
    throw new Error('Retry did not complete the original task');
  }
}
