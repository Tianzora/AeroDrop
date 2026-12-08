// 结构债的机械上限：只许往下调，不许悄悄新增。

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

const readText = (relativePath: string): string =>
  readFileSync(join(ROOT, relativePath), 'utf8').replace(/\r\n/g, '\n');

const trackedSources = (): string[] =>
  execFileSync('git', ['ls-files', 'services', 'src', 'components'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => /\.(ts|tsx)$/.test(line))
    .filter((line) => !/\.test\.(ts|tsx)$/.test(line))
    .filter((line) => !line.endsWith('.d.ts'));

test('生产代码里的 as any 不得超过当轮上限（只降不升）', () => {
  const LIMIT = 12;
  const files = trackedSources();
  const offenders = files
    .map((file) => ({ file, count: (readText(file).match(/\bas any\b/g) ?? []).length }))
    .filter((entry) => entry.count > 0);

  const total = offenders.reduce((sum, entry) => sum + entry.count, 0);
  assert.ok(
    total <= LIMIT,
    `as any 总数 ${total} 超过上限 ${LIMIT}：${offenders.map((entry) => `${entry.file}=${entry.count}`).join(', ')}`
  );
});

test('千行组件的体量不得超过当轮上限（只降不升）', () => {
  const limits: [string, number][] = [
    ['components/Receiver.tsx', 3367],
    ['components/ScreenShare.tsx', 3496],
    ['components/Sender.tsx', 1670],
  ];
  for (const [file, limit] of limits) {
    const lines = (readText(file).match(/\n/g) ?? []).length;
    assert.ok(lines <= limit, `${file} 有 ${lines} 行，超过上限 ${limit}；请把状态机下沉到 services/`);
  }
});

test('覆盖率白名单预算不得被放宽', () => {
  const source = readText('scripts/check-coverage-scope.mjs');
  const components = source.slice(source.indexOf('components: {'));
  assert.match(components, /allowlistBudget: \{ maxEntries: 1, maxExcludedLineShare: 0\.25 \}/, '组件白名单预算被改动');
  const services = source.slice(source.indexOf('services: {'), source.indexOf('components: {'));
  assert.match(
    services,
    /allowlistBudget: \{ maxEntries: 2, maxExcludedLineShare: 0\.05 \}/,
    '服务白名单预算被改动'
  );
});
