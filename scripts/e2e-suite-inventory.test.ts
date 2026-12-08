import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

// 校验产品级 Playwright 配置确实覆盖了两个核心 spec，避免 testMatch 改坏导致整个文件静默不跑。
const ROOT = join(import.meta.dirname, '..');

const countTests = (file: string): number => {
  const source = readFileSync(join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
  return source.match(/^[ \t]*test\(/gm)?.length ?? 0;
};

const readRepoFile = (file: string): string =>
  readFileSync(join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');

const listProductTests = (): { total: number; files: number } | null => {
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const result = spawnSync(
    npx,
    ['playwright', 'test', '--list', '--config=playwright.product.config.ts'],
    {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60_000,
      shell: process.platform === 'win32',
    }
  );
  if (result.error || result.status !== 0) return null;
  const match = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.match(
    /Total:\s+(\d+)\s+tests?\s+in\s+(\d+)\s+files?/i
  );
  return match ? { total: Number(match[1]), files: Number(match[2]) } : null;
};

test('product 配置的 testMatch 同时选中 screenshare 与 product-transfer 且 spec 有效', () => {
  const specs = ['e2e/product-transfer.spec.ts', 'e2e/screenshare.spec.ts'];
  for (const file of specs) {
    assert.ok(existsSync(join(ROOT, file)), `缺少产品级 E2E 用例文件：${file}`);
    assert.ok(countTests(file) > 0, `${file} 中未解析到任何 test() 用例`);
  }

  const config = readRepoFile('playwright.product.config.ts');
  const testMatch = config.match(/testMatch:\s*\[([^\]]*)\]/);
  assert.ok(testMatch, 'playwright.product.config.ts 里找不到 testMatch 数组');
  const patterns = Array.from(testMatch[1].matchAll(/['"]([^'"]+)['"]/g), (match) => match[1]);
  for (const spec of ['screenshare.spec.ts', 'product-transfer.spec.ts']) {
    assert.ok(
      patterns.includes(spec),
      `playwright.product.config.ts 的 testMatch 少了 ${spec}：删掉它会导致整个文件从产品级 E2E 中静默消失`
    );
  }

  const expectedTotal = specs.reduce((sum, file) => sum + countTests(file), 0);
  const listed = listProductTests();
  if (listed) {
    assert.equal(listed.files, specs.length, 'testMatch 必须恰好覆盖两个产品级 spec 文件');
    assert.equal(
      listed.total,
      expectedTotal,
      `--list 解析出 ${listed.total} 条产品级用例，但静态计数为 ${expectedTotal} 条`
    );
  }
});
