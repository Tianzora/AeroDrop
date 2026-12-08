import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  NEWLINE,
  SCOPES,
  auditAllowlistReason,
  countSourceLines,
  describeFailures,
  evaluateAllowlistBudget,
  evaluateThresholds,
  inspect,
  listKnownPaths,
  listTrackedSources,
  parseAggregate,
  parseReport,
} from './check-coverage-scope.mjs';

const scriptPath = path.resolve('scripts/check-coverage-scope.mjs');

const runGuard = (...args: string[]) =>
  spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8' });

interface ReportFixture {
  name: string;
  report: string;
  expected: string[];
  allowedUncovered: Map<string, string>;
  untrackedFiles?: Set<string>;
  wantFailure: string | null;
  wantRowCount?: number;
  wantUntracked?: string[];
  wantAllowedMissing?: string[];
  thresholds?: { minLines: number; minBranches: number; minFunctions: number };
  wantThresholdFailure?: string | null;
}

const REPORT_FIXTURES: ReportFixture[] = [
  {
    name: 'ℹ 行（本地 Node 24）能解析',
    report: 'ℹ  Foo.tsx               | 100.00 |  100.00 |  100.00 | \nℹ all files               | 100.00 |  100.00 |  100.00 | ',
    expected: ['components/Foo.tsx'],
    allowedUncovered: new Map(),
    wantFailure: null,
  },
  {
    name: '# 行（CI 上的 Node 22）能解析',
    report: '#  Foo.tsx               |  50.00 |   50.00 |   50.00 | 3-4',
    expected: ['components/Foo.tsx'],
    allowedUncovered: new Map(),
    wantFailure: null,
  },
  {
    name: 'ANSI 彩色行能解析',
    report: '\u001b[33mℹ  Foo.tsx               |  50.00 |   50.00 |   50.00 |\u001b[39m',
    expected: ['components/Foo.tsx'],
    allowedUncovered: new Map(),
    wantFailure: null,
  },
  {
    name: '表头/分隔线/目录行不计入行数',
    report: [
      'ℹ file                    | line % | branch % | funcs % | uncovered lines',
      'ℹ ------------------------ | ------ | -------- | ------- |',
      'ℹ components              |        |          |         |',
      'ℹ  Foo.tsx               | 100.00 |  100.00 |  100.00 |',
    ].join('\n'),
    expected: ['components/Foo.tsx'],
    allowedUncovered: new Map(),
    wantFailure: null,
    wantRowCount: 1,
  },
  {
    name: '缺失文件会被点名',
    report: 'ℹ  Foo.tsx               | 100.00 |  100.00 |  100.00 |',
    expected: ['components/Foo.tsx', 'components/Bar.tsx'],
    allowedUncovered: new Map(),
    wantFailure: 'components/Bar.tsx',
  },
  {
    name: '白名单文件缺失只作为例外记录',
    report: 'ℹ  Foo.tsx               | 100.00 |  100.00 |  100.00 |',
    expected: ['components/Foo.tsx', 'components/Bar.tsx'],
    allowedUncovered: new Map([['components/Bar.tsx', 'fixture']]),
    wantFailure: null,
    wantAllowedMissing: ['components/Bar.tsx'],
  },
  {
    name: 'line 覆盖率 0% 判失败',
    report: 'ℹ  Foo.tsx               |   0.00 |    0.00 |    0.00 | 1-40',
    expected: ['components/Foo.tsx'],
    allowedUncovered: new Map(),
    wantFailure: 'line 覆盖率为 0%',
  },
  {
    name: '白名单文件 0% 不重复报',
    report: 'ℹ  Foo.tsx               |   0.00 |    0.00 |    0.00 | 1-40',
    expected: ['components/Foo.tsx'],
    allowedUncovered: new Map([['components/Foo.tsx', 'fixture']]),
    wantFailure: null,
  },
  {
    name: '报告行数不足判解析失效',
    report: 'ℹ  Foo.tsx               | 100.00 |  100.00 |  100.00 |',
    expected: ['components/Foo.tsx', 'components/Bar.tsx', 'components/Baz.tsx', 'components/Qux.tsx'],
    allowedUncovered: new Map([
      ['components/Baz.tsx', 'fixture'],
      ['components/Qux.tsx', 'fixture'],
    ]),
    wantFailure: '解析规则可能已失效',
  },
  {
    name: '报告行给完整相对路径（services 组）能对上',
    report: 'ℹ services/receive/persistedDirectoryHandle.ts | 100.00 | 100.00 | 100.00 |',
    expected: ['services/receive/persistedDirectoryHandle.ts'],
    allowedUncovered: new Map(),
    wantFailure: null,
  },
  {
    name: '分组缩进的裸文件名必须按目录栈还原（同名文件在另一目录也存在）',
    report: [
      '\u2139 services                  |        |          |         |',
      '\u2139  transfer                 |        |          |         |',
      '\u2139   sendChunkSize.ts        |  90.00 |   70.00 |   50.00 |',
      '\u2139 src                       |        |          |         |',
      '\u2139  transfer                 |        |          |         |',
      '\u2139   sendChunkSize.ts        |  80.00 |   60.00 |   40.00 |',
      '\u2139 all files                 |  85.00 |   65.00 |   45.00 |',
    ].join(NEWLINE),
    expected: ['services/transfer/sendChunkSize.ts', 'src/transfer/sendChunkSize.ts'],
    allowedUncovered: new Map(),
    wantFailure: null,
    wantRowCount: 2,
  },
  {
    name: '工作树里未跟踪的新文件只提示、不判红',
    report:
      '\u2139 services                                   |        |          |         |' +
      NEWLINE +
      '\u2139  screenShare                              |        |          |         |' +
      NEWLINE +
      '\u2139   shareStreamLifecycle.ts                 |   0.00 |    0.00 |    0.00 | 1-40' +
      NEWLINE +
      '\u2139 all files                                 |   0.00 |    0.00 |    0.00 |',
    expected: [],
    allowedUncovered: new Map(),
    untrackedFiles: new Set(['services/screenShare/shareStreamLifecycle.ts']),
    wantFailure: null,
    wantUntracked: ['services/screenShare/shareStreamLifecycle.ts'],
  },
  {
    name: '报告行给后缀路径（components 组印成 receiver/X.tsx）能对上',
    report: 'ℹ receiver/ReceiverUI.tsx | 60.00 | 50.00 | 58.00 |',
    expected: ['components/receiver/ReceiverUI.tsx'],
    allowedUncovered: new Map(),
    wantFailure: null,
  },
  {
    name: 'scope 内掉点会红（门槛只看 all files 汇总行）',
    report:
      '\u2139 Foo.tsx | 40.00 | 58.00 | 40.00 |' + NEWLINE + '\u2139 all files | 51.80 | 58.00 | 40.00 |',
    expected: ['components/Foo.tsx'],
    allowedUncovered: new Map(),
    wantFailure: null,
    thresholds: { minLines: 60, minBranches: 58, minFunctions: 40 },
    wantThresholdFailure: '行覆盖率 51.80% 低于门槛 60%',
  },
  {
    name: 'exclude 生效的报告：scope 数字达标即通过',
    report:
      '\u2139 Foo.tsx | 90.00 | 70.00 | 50.00 |' + NEWLINE + '\u2139 all files | 62.00 | 60.00 | 45.00 |',
    expected: ['components/Foo.tsx'],
    allowedUncovered: new Map(),
    wantFailure: null,
    thresholds: { minLines: 60, minBranches: 58, minFunctions: 40 },
    wantThresholdFailure: null,
  },
  {
    name: '报告缺少 all files 汇总行按解析失效处理',
    report: '\u2139 Foo.tsx | 100.00 | 100.00 | 100.00 |',
    expected: ['components/Foo.tsx'],
    allowedUncovered: new Map(),
    wantFailure: null,
    thresholds: { minLines: 60, minBranches: 58, minFunctions: 40 },
    wantThresholdFailure: 'all files 汇总行',
  },
  {
    name: '范围外文件混进报告（exclude 失效）必须失败',
    report:
      '\u2139 Foo.tsx | 100.00 | 100.00 | 100.00 |' +
      NEWLINE +
      '\u2139 constants/transfer.ts | 10.00 | 10.00 | 10.00 |' +
      NEWLINE +
      '\u2139 all files | 55.00 | 55.00 | 55.00 |',
    expected: ['components/Foo.tsx'],
    allowedUncovered: new Map(),
    wantFailure: '不属于本 scope',
  },
  {
    name: '同名文件遮蔽（两个目录同名、报告只给裸名）必须失败',
    report: 'ℹ Foo.tsx | 100.00 | 100.00 | 100.00 |',
    expected: ['services/a/Foo.tsx', 'services/b/Foo.tsx'],
    allowedUncovered: new Map([['services/b/Foo.tsx', 'fixture']]),
    wantFailure: '同名遮蔽',
  },
  {
    name: '白名单条目属于别的 scope 必须失败',
    report: [
      'ℹ all files               |  90.00 |    90.00 |   90.00 |',
      'ℹ services/a/Foo.tsx      |  90.00 |    90.00 |   90.00 |',
    ].join(NEWLINE),
    expected: ['services/a/Foo.tsx'],
    allowedUncovered: new Map([['components/Other.tsx', 'fixture']]),
    wantFailure: '不属于本 scope',
  },
];

const BUDGET_FIXTURES = [
  {
    name: '白名单在预算内可以通过',
    entries: [{ lines: 10 }, { lines: 20 }],
    totalLines: 1000,
    limit: { maxEntries: 2, maxExcludedLineShare: 0.7 },
    wantFailure: null,
  },
  {
    name: '白名单多一条就超条目上限，必须失败',
    entries: [{ lines: 10 }, { lines: 20 }, { lines: 30 }],
    totalLines: 1000,
    limit: { maxEntries: 2, maxExcludedLineShare: 0.7 },
    wantFailure: '超过上限 2 条',
  },
  {
    name: '被排除行数占比超上限，必须失败',
    entries: [{ lines: 700 }, { lines: 60 }],
    totalLines: 1000,
    limit: { maxEntries: 3, maxExcludedLineShare: 0.7 },
    wantFailure: '超过上限 70%',
  },
  {
    name: '总行数算成 0 时占比预算必须失败，不能当成 0% 通过',
    entries: [{ lines: 10 }],
    totalLines: 0,
    limit: { maxEntries: 3, maxExcludedLineShare: 0.8 },
    wantFailure: '总行数算出来是 0',
  },
  {
    name: '条目上限配置坏掉，必须失败',
    entries: [{ lines: 1 }],
    totalLines: 10,
    limit: { maxEntries: Number.NaN, maxExcludedLineShare: 0.7 },
    wantFailure: '条目上限配置不是数字',
  },
] as const;

const POLICY_FIXTURES = [
  { name: 'services 行门槛 85', scope: 'services', path: ['defaults', 'minLines'], expected: 85 },
  { name: 'services 分支门槛 78', scope: 'services', path: ['defaults', 'minBranches'], expected: 78 },
  { name: 'services 函数门槛 75', scope: 'services', path: ['defaults', 'minFunctions'], expected: 75 },
  { name: 'services 白名单条目上限 2', scope: 'services', path: ['allowlistBudget', 'maxEntries'], expected: 2 },
  { name: 'services 白名单行占比上限 5%', scope: 'services', path: ['allowlistBudget', 'maxExcludedLineShare'], expected: 0.05 },
  { name: 'components 行门槛 60', scope: 'components', path: ['defaults', 'minLines'], expected: 60 },
  { name: 'components 分支门槛 75', scope: 'components', path: ['defaults', 'minBranches'], expected: 75 },
  { name: 'components 函数门槛 23', scope: 'components', path: ['defaults', 'minFunctions'], expected: 23 },
  { name: 'components 白名单条目上限 0', scope: 'components', path: ['allowlistBudget', 'maxEntries'], expected: 0 },
  { name: 'components 白名单行占比上限 0%', scope: 'components', path: ['allowlistBudget', 'maxExcludedLineShare'], expected: 0 },
] as const;

const REASON_FIXTURES = [
  {
    name: '理由引用真实存在的测试文件可以通过',
    reason: '模块顶层读取 self，算法本体在 services/hashUtils.ts，已有单测 services/hashUtils.test.ts 覆盖',
    knownPaths: ['services/hashUtils.test.ts'],
    wantFailure: null,
  },
  {
    name: '理由引用不存在的测试文件必须失败',
    reason: '模块顶层读取 self，算法本体在 services/hashUtils.ts，已有单测 services/hashUtils.test.ts 覆盖',
    knownPaths: ['services/connectionPolicy.test.ts'],
    wantFailure: '不存在的测试文件 services/hashUtils.test.ts',
  },
  {
    name: '理由太短必须失败',
    reason: '跑不了',
    knownPaths: [],
    wantFailure: '理由太短',
  },
] as const;

const readPolicyValue = (node: unknown, keys: readonly string[]): unknown =>
  keys.reduce<unknown>(
    (current, key) =>
      current && typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined,
    node
  );

test('报告解析、分母归属、0% 行与阈值判定规则全部符合预期', () => {
  for (const testCase of REPORT_FIXTURES) {
    const rows = parseReport(testCase.report);
    const state = inspect({
      expected: testCase.expected,
      rows,
      allowedUncovered: testCase.allowedUncovered,
      untrackedFiles: testCase.untrackedFiles ?? new Set(),
    });
    const problems = describeFailures(state);

    if (testCase.wantRowCount !== undefined) {
      assert.equal(state.rowCount, testCase.wantRowCount, `[${testCase.name}] 行数不符`);
    }
    if (testCase.wantFailure === null) {
      assert.deepEqual(problems, [], `[${testCase.name}] 期望通过，实际失败：\n${problems.join('\n')}`);
    } else {
      assert.ok(
        problems.some((problem: string) => problem.includes(testCase.wantFailure!)),
        `[${testCase.name}] 期望失败信息包含「${testCase.wantFailure}」，实际：\n${problems.join('\n') || '（无失败）'}`
      );
    }
    for (const pending of testCase.wantUntracked ?? []) {
      assert.ok(state.untracked.includes(pending), `[${testCase.name}] 期望 ${pending} 被记为未跟踪提示`);
    }
    for (const allowed of testCase.wantAllowedMissing ?? []) {
      assert.ok(state.allowedMissing.includes(allowed), `[${testCase.name}] 期望 ${allowed} 被记为已知例外`);
    }
    if (testCase.thresholds) {
      const thresholdProblems = evaluateThresholds({
        aggregate: parseAggregate(testCase.report),
        thresholds: testCase.thresholds,
      });
      if (testCase.wantThresholdFailure === null) {
        assert.deepEqual(thresholdProblems, [], `[${testCase.name}] 期望门槛通过`);
      } else {
        assert.ok(
          thresholdProblems.some((problem: string) => problem.includes(testCase.wantThresholdFailure!)),
          `[${testCase.name}] 期望门槛失败包含「${testCase.wantThresholdFailure}」，实际：${thresholdProblems.join('；')}`
        );
      }
    }
  }
});

test('白名单预算规则（条目上限、行数占比上限、0 行防绕过）符合预期', () => {
  for (const testCase of BUDGET_FIXTURES) {
    const report = evaluateAllowlistBudget({
      entries: testCase.entries,
      totalLines: testCase.totalLines,
      budget: testCase.limit,
    });
    const problems = [...report.entryFailures, ...report.shareFailures];
    if (testCase.wantFailure === null) {
      assert.deepEqual(problems, [], `[${testCase.name}] 期望通过，实际：${problems.join('；')}`);
    } else {
      assert.ok(
        problems.some((problem: string) => problem.includes(testCase.wantFailure)),
        `[${testCase.name}] 期望包含「${testCase.wantFailure}」，实际：${problems.join('；') || '（无失败）'}`
      );
    }
  }
});

test('白名单理由校验与真实 knownPaths 清单有效', () => {
  for (const testCase of REASON_FIXTURES) {
    const problems = auditAllowlistReason({
      reason: testCase.reason,
      knownPaths: new Set(testCase.knownPaths),
    });
    if (testCase.wantFailure === null) {
      assert.deepEqual(problems, [], `[${testCase.name}] 期望通过`);
    } else {
      assert.ok(
        problems.some((problem: string) => problem.includes(testCase.wantFailure)),
        `[${testCase.name}] 期望包含「${testCase.wantFailure}」，实际：${problems.join('；') || '（无失败）'}`
      );
    }
  }

  const knownPaths = listKnownPaths();
  assert.ok(
    knownPaths.has('scripts/check-coverage-scope.test.ts'),
    '真实 knownPaths 必须包含测试文件 scripts/check-coverage-scope.test.ts'
  );
  assert.deepEqual(
    auditAllowlistReason({
      reason: '算法本体在 scripts/check-coverage-scope.test.ts 里覆盖，这里只是入口',
      knownPaths,
    }),
    []
  );
});

test('SCOPES 阈值与白名单预算政策不被静默放宽', () => {
  for (const testCase of POLICY_FIXTURES) {
    const actual = readPolicyValue(SCOPES[testCase.scope], testCase.path);
    const label = `${testCase.scope}.${testCase.path.join('.')}`;
    assert.equal(
      Number(actual),
      testCase.expected,
      `[政策] ${label} 期望 ${testCase.expected}，实际 ${JSON.stringify(actual)}（放宽门槛属于政策变更）`
    );
  }
});

test('真实 git 树中的白名单条目、理由与 coverageExclude 均有效且未超预算', () => {
  const allTracked = listTrackedSources(['.']);
  const knownPaths = listKnownPaths();

  for (const [scopeName, scope] of Object.entries(SCOPES)) {
    for (const [file, reason] of scope.allowedUncovered) {
      assert.ok(allTracked.includes(file), `[${scopeName}] 白名单条目 ${file} 不在 git 清单里`);
      assert.deepEqual(
        auditAllowlistReason({ reason, knownPaths }),
        [],
        `[${scopeName}] 白名单条目 ${file} 理由审计失败`
      );
    }
    for (const pattern of scope.coverageExclude) {
      const prefix = pattern.replace(/\/\*\*$/, '/');
      const hits = allTracked.filter((file: string) => file === pattern || file.startsWith(prefix));
      assert.ok(hits.length > 0, `[${scopeName}] coverageExclude 条目 ${pattern} 未命中任何源文件`);
      const own = scope.listFiles().filter((file: string) => file === pattern || file.startsWith(prefix));
      assert.deepEqual(own, [], `[${scopeName}] coverageExclude 误排除了本 scope 源文件`);
    }

    const scopeFiles = scope.listFiles();
    const entries = scopeFiles
      .filter((file: string) => scope.allowedUncovered.has(file))
      .map((file: string) => ({ file, lines: countSourceLines(file) }));
    const totalLines = scopeFiles.reduce((sum: number, file: string) => sum + countSourceLines(file), 0);
    const budgetReport = evaluateAllowlistBudget({
      entries,
      totalLines,
      budget: scope.allowlistBudget,
    });
    assert.deepEqual(budgetReport.entryFailures, [], `[${scopeName}] 白名单条目超上限`);
    assert.deepEqual(budgetReport.shareFailures, [], `[${scopeName}] 白名单行占比超上限`);
  }
});

test('CI 里两个 scope 的守卫都被执行，浏览器用例排在 verify 之后', () => {
  const workflow = readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8').replace(
    /\r\n/g,
    '\n'
  );

  assert.match(workflow, /check-coverage-scope\.mjs --scope=services/);
  assert.match(workflow, /check-coverage-scope\.mjs --scope=components/);
  assert.match(workflow, /^  coverage-components:\r?$/m);
  assert.equal((workflow.match(/^    needs: verify\r?$/gm) ?? []).length, 2);
});

test('未知 scope 以退出码 2 拒绝并列出可用值', () => {
  const result = runGuard('--scope=not-a-scope');

  assert.equal(result.status, 2, `期望退出码 2，实际 ${result.status}\n${result.stderr}`);
  assert.match(result.stderr, /未知 scope「not-a-scope」/);
  assert.match(result.stderr, /services \| components/);
});
