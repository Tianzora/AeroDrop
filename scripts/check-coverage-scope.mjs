#!/usr/bin/env node
/**
 * 覆盖率「分母」守卫（两个 scope：services/src 与 components）。
 *
 * 背景：Node 的 `--test-coverage-include` 只是**报告过滤器**，不会把没被任何测试
 * import 的源文件补进分母。于是 `src/worker.ts`、`components/Sender.tsx` 这类只有
 * 集成路径才会加载的文件，长期可以零覆盖而门禁全绿（工程评审明确点过这条）。
 *
 * 做法：用 git 列出该 scope 的所有生产源文件，跑一次该 scope 的测试套件并解析覆盖率
 * 报告，然后要求每个源文件都在报告里出现（可以是 0%，但不能消失）；报告行里 line
 * 覆盖率为 0% 的、且不在白名单里的文件同样算失败（「进了分母但一行没跑」不是回归证据）。
 *
 * 用法：
 *   node ./scripts/check-coverage-scope.mjs [--scope=services|components]
 *                                          [--min-lines=85] [--min-branches=78] [--min-functions=75]
 *
 * 说明：只解析人类可读报告里的路径，不额外引入依赖。报告行按「完整相对路径 → 路径
 * 后缀」映射回 git 清单，而不是只比 basename：两个不同目录的同名文件（例如两个
 * bitratePolicy.ts）在报告里会互相遮蔽，只比 basename 时行数照样够、检查全绿。后缀
 * 命中多个文件时直接判定失败。
 *
 * 另有第二道校验「报告行数 >= 期望文件数 - 白名单」：解析正则一旦被上游输出格式改动
 * 打破，这里直接失败，而不是安静地漏掉一批文件。
 *
 * 白名单本身也有预算（每个 scope 的 `allowlistBudget`）：条目数上限 + 被排除行数占本
 * scope 总行数的比例上限。解析、判定、预算与阈值政策单测见 `scripts/check-coverage-scope.test.ts`。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 报告是逐行解析的：拼换行统一用它，免得源码里出现转义字符。
const NEWLINE = String.fromCharCode(10);

const readArg = (name, fallback) => {
  const hit = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*m/g, '');

// 行首标记不写死：本地 Node 24 是 `ℹ`，CI 上的 Node 22 观察到 `#`，日志前缀偶尔还会
// 把它替换掉。先剥 ANSI，再接受「可选标记 + 文件名 + 竖线」。
const REPORT_ROW = /^\s*[ℹ#]?\s?([^|]*)\|/;
const FILE_NAME = /\.tsx?$/;
const DASHES_ONLY = /^-+$/;

const listTrackedSources = (dirs) => {
  const listed = execFileSync('git', ['ls-files', ...dirs], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((file) => /\.(ts|tsx)$/.test(file))
    .filter((file) => !/\.test\.(ts|tsx)$/.test(file))
    .filter((file) => !file.endsWith('.d.ts'));
  return [...new Set(listed)].sort();
};

/**
 * 工作树里的全部路径：已跟踪 + 未跟踪但没被 ignore 的文件（测试文件也在内）。
 * 白名单理由里引用的测试文件属于这一类 —— 它们永远不会出现在 listTrackedSources
 * 的结果里（那里刻意滤掉了 *.test.*），拿那份清单校验存在性必然把真文件误报成
 * 「不存在」，于是这条检查永远为真，等于没有检查。
 */
const listKnownPaths = () => {
  const listed = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split(NEWLINE)
    .map((line) => line.trim())
    .filter(Boolean);
  return new Set(listed);
};

/**
 * 允许暂时不进入覆盖率分母的例外。新文件默认必须被测试加载；只有登记在这里、
 * 且写了理由的文件才不会让守卫失败。加新条目等于承认这块没有回归证据，别随手加。
 */
const SCOPES = {
  services: {
    title: 'services/ + src/',
    // 分母 = 这两个目录下的全部生产源文件；components/ 由另一个 scope 负责。
    roots: ['services', 'src'],
    listFiles: () => listTrackedSources(['services', 'src']),
    // 分母 = services/ + src/ 全部源码。服务测试会顺带加载 constants/ 与 types/，
    // 不排除的话 all files 汇总行是混合口径，范围外文件掉点也能把判定拉过去。
    coverageExclude: ['components/**', 'constants/**', 'types/**', 'e2e/**', 'scripts/**'],
    suiteTargets: ['services'],
    defaults: { minLines: '85', minBranches: '78', minFunctions: '75' },
    // 白名单预算：2 条 / 5% 行。现在是 2 条共 152 行（0.87%），余量只留给「Node 里
    // 真的加载不了」的新文件；超了说明有人在把整块逻辑挪出分母。
    allowlistBudget: { maxEntries: 2, maxExcludedLineShare: 0.05 },
    allowedUncovered: new Map([
      [
        'services/crc32.worker.ts',
        'module worker 入口：模块顶层读取 `self` 并挂 `self.onmessage`，Node 全局没有 `self`，import 即抛 ReferenceError；CRC32 算法本体在 services/hashUtils.ts，已有单测',
      ],
      [
        'services/receive/persistedDirectoryHandle.ts',
        '真实路径需要浏览器：Node 没有 IndexedDB（IDBFactory），存进库里的又是 FileSystemDirectoryHandle，测试里造不出可结构化克隆的句柄；假 IDB 只能验证调用序列，验证不了句柄往返',
      ],
    ]),
  },
  components: {
    title: 'components/',
    roots: ['components'],
    listFiles: () => listTrackedSources(['components']),
    // 组件套件会顺带加载 services/、constants/、types/ 的文件（它们属于 services scope
    // 的分母）。不排除的话 node:test 的「all files」汇总行是混合口径：组件实际掉到
    // 51.8% 也能过 60% 的门槛。这条 exclude 让门槛只落在 components/ 上。
    coverageExclude: ['services/**', 'constants/**', 'types/**', 'src/**'],
    // 组件套件之外再显式加载 scripts/component-import-smoke.test.ts：ErrorBoundary 和
    // PWAInstallPrompt 在 Node 里本来就能加载（实测 import 成功），却没有任何组件测试
    // import 它们。没有这条冒烟，它们永远进不了分母，守卫就又变成一句空话。
    suiteTargets: ['components', 'scripts/component-import-smoke.test.ts'],
    // 阈值 = 全量组件（含 Receiver/ScreenShare/Sender）进入分母后的回归基线。
    defaults: { minLines: '60', minBranches: '75', minFunctions: '23' },
    // 白名单预算归零：Receiver 已按需动态加载 streamsaver，components/ 全部生产文件
    // 均已进入 Node 覆盖率分母，不允许再开白名单后门。
    allowlistBudget: { maxEntries: 0, maxExcludedLineShare: 0 },
    allowedUncovered: new Map(),
  },
};

// ---------------------------------------------------------------------------
// 纯函数：解析报告、判定是否失败（供 CLI 与 scripts/check-coverage-scope.test.ts 复用）。
// ---------------------------------------------------------------------------

/** 解析人类可读覆盖率报告，只保留「报告里的路径 + line%」；表头/分隔线/目录行不计入。 */
const parsePercent = (cell) => {
  const value = Number.parseFloat((cell ?? '').trim());
  return Number.isFinite(value) ? value : null;
};

/**
 * 覆盖率报告是分组打印的：目录行没有扩展名（`services`、`receive` 这种多级目录靠缩进
 * 表示层级），文件行印的是裸文件名、缩进比所属目录多一层。所以裸名必须用目录栈还原成
 * 相对路径，否则 `constants/signaling.ts` 会被当成 `services/signaling.ts`。
 */
const parseReport = (output) => {
  const rows = [];
  const dirs = [];
  for (const line of stripAnsi(output).split('\n')) {
    const match = line.match(REPORT_ROW);
    if (!match) continue;
    const cells = line.split('|');
    // 只吃掉「标记 + 一个空格」，其余前导空格就是层级。
    const body = line.replace(/^\s*[\u2139#]?\s?/, '');
    const indent = body.length - body.trimStart().length;
    const name = match[1].trim();
    if (!name || DASHES_ONLY.test(name)) continue;
    if (!FILE_NAME.test(name)) {
      // 表头 `file`、目录行都走到这里：只有形如标识符的名字才是目录。
      if (/^[\w.-]+$/.test(name) && name !== 'file') {
        dirs.length = indent + 1;
        dirs[indent] = name;
      }
      continue;
    }
    const prefix = dirs.slice(0, indent).filter(Boolean).join('/');
    rows.push({
      name: prefix ? `${prefix}/${name}` : name,
      linePercent: parsePercent(cells[1]),
      branchPercent: parsePercent(cells[2]),
      functionsPercent: parsePercent(cells[3]),
    });
  }
  return rows;
};

/**
 * 取报告末尾的 `all files` 汇总行。门槛必须落在这一行上：它由 node:test 按真实的
 * 行/分支/函数计数加权算出，而我们手上只有每行百分比，自己求平均是假口径。
 * 配合 scope.coverageExclude，这条汇总行就恰好只统计本 scope 的文件。
 */
const AGGREGATE_ROW = /^\s*(?:[\u2139#]\s*)?all files\s+\|/;

const parseAggregate = (output) => {
  for (const line of stripAnsi(output).split('\n')) {
    if (!AGGREGATE_ROW.test(line)) continue;
    const cells = line.split('|');
    return {
      linePercent: parsePercent(cells[1]),
      branchPercent: parsePercent(cells[2]),
      functionsPercent: parsePercent(cells[3]),
    };
  }
  return null;
};

const formatAggregate = (aggregate) => {
  if (!aggregate) return '（报告里没有 all files 汇总行）';
  const show = (value) => (value === null ? 'n/a' : `${value.toFixed(2)}%`);
  return `行 ${show(aggregate.linePercent)} / 分支 ${show(aggregate.branchPercent)} / 函数 ${show(aggregate.functionsPercent)}`;
};

/**
 * 门槛判定：只看 scope 汇总行，且必须显式给出三个数字。缺失汇总行按失败处理——
 * 上游输出格式一变就红，而不是安静地跳过门槛。
 */
const THRESHOLD_CHECKS = [
  ['行覆盖率', 'linePercent', 'minLines'],
  ['分支覆盖率', 'branchPercent', 'minBranches'],
  ['函数覆盖率', 'functionsPercent', 'minFunctions'],
];

const evaluateThresholds = ({ aggregate, thresholds }) => {
  if (!aggregate) {
    return ['覆盖率报告里没有 all files 汇总行，无法判定门槛（解析规则可能已失效）'];
  }
  const failures = [];
  for (const [label, valueKey, minimumKey] of THRESHOLD_CHECKS) {
    const value = aggregate[valueKey];
    const minimum = thresholds[minimumKey];
    if (value === null) {
      failures.push(`${label}无法从报告里解析出来`);
      continue;
    }
    if (!Number.isFinite(minimum)) {
      failures.push(`门槛 ${minimumKey} 不是合法数字（收到 ${minimum}）`);
      continue;
    }
    if (value < minimum) {
      failures.push(`${label} ${value.toFixed(2)}% 低于门槛 ${minimum}%`);
    }
  }
  return failures;
};

/**
 * 白名单预算：条目会把文件整块挪出分母，而 `minimumReported` 恰好跟着条目数一起
 * 下降 —— 于是「组件门槛」可以一路变成空话。两个机械上限：条目数（政策）与被排除
 * 行数占本 scope 总行数的比例（真实口径）。
 */
const countSourceLines = (file) => {
  const content = readFileSync(path.join(root, file), 'utf8');
  let lines = 0;
  for (const char of content) if (char === NEWLINE) lines += 1;
  if (!content.endsWith(NEWLINE)) lines += 1;
  return lines;
};

const evaluateAllowlistBudget = ({ entries, totalLines, budget }) => {
  const entryFailures = [];
  const shareFailures = [];
  if (!Number.isFinite(budget.maxEntries)) {
    entryFailures.push(`白名单条目上限配置不是数字（收到 ${budget.maxEntries}）`);
  } else if (entries.length > budget.maxEntries) {
    entryFailures.push(
      `白名单条目 ${entries.length} 条，超过上限 ${budget.maxEntries} 条：` +
        '加例外等于承认这块没有回归证据，先删旧条目，或明确提高上限并在评审里解释'
    );
  }
  const excludedLines = entries.reduce((sum, entry) => sum + entry.lines, 0);
  const share = totalLines > 0 ? excludedLines / totalLines : 0;
  // totalLines=0 意味着行数这一半被静默废掉了（统计函数返回 0、根路径写错、文件读空）。
  // 白名单非空时这一定是 bug，不能当成「占比 0%，绿灯」。
  if (totalLines === 0 && entries.length > 0) {
    shareFailures.push(
      `白名单有 ${entries.length} 条，但本 scope 的总行数算出来是 0：占比预算失效，` +
        '检查 countSourceLines / root 路径，不要把这个状态下当成通过'
    );
  }
  if (totalLines > 0 && share > budget.maxExcludedLineShare) {
    shareFailures.push(
      `白名单把 ${excludedLines}/${totalLines} 行（${(share * 100).toFixed(2)}%）整块挪出了分母，` +
        `超过上限 ${(budget.maxExcludedLineShare * 100).toFixed(0)}%：` +
        '要么把这些文件真正加载进 Node 测试，要么把可测的状态机逻辑抽到 services/ 再写单测'
    );
  }
  return { entryFailures, shareFailures, excludedLines, totalLines, share };
};

const formatAllowlistBudget = ({ excludedLines, totalLines, share }, budget) =>
  `白名单预算 ${excludedLines}/${totalLines} 行（${(share * 100).toFixed(2)}%，` +
  `上限 ${(budget.maxExcludedLineShare * 100).toFixed(0)}%），条目上限 ${budget.maxEntries} 条`;

/**
 * 把报告行映射回 git 清单里的相对路径。
 * - 先比完整相对路径（`services/x/y.ts` 就是 git 里的相对路径）；
 * - 再比路径后缀：Node 报告印的是相对「各组公共根」的路径，components 组里
 *   `components/receiver/ReceiverUI.tsx` 会印成 `receiver/ReceiverUI.tsx`，src 组
 *   则直接印裸名 `worker.ts`，两种都得认；
 * - 后缀命中多个文件 = 同名遮蔽：行数校验此时照样通过，只有这一层能拦住。
 */
const resolveRowFiles = (name, expected) =>
  expected.filter((file) => file === name || file.endsWith(`/${name}`));

const inspect = ({ expected, rows, allowedUncovered, untrackedFiles = new Set() }) => {
  const resolved = rows.map((row) => ({ row, files: resolveRowFiles(row.name, expected) }));
  const ambiguous = resolved.filter((entry) => entry.files.length > 1);
  const matched = new Set(
    resolved.flatMap((entry) => (entry.files.length === 1 ? entry.files : []))
  );
  // 报告里的行解析不到本 scope 的任何文件 = 范围外文件混进了分母（coverageExclude
  // 漏了某个目录，或者新加了一个会被顺带加载的源码目录）。以前这种行是被静默忽略的。
  const unresolved = resolved
    .filter((entry) => entry.files.length === 0)
    .map((entry) => entry.row.name);
  // 工作树里还没 `git add` 的新源码（别人正在改的文件）会出现在本地报告里，却不在 git
  // 清单里。CI 上不存在这种行，本地不该因此判红，只提示一句。
  const untracked = unresolved.filter((name) => untrackedFiles.has(name));
  const unmatched = unresolved.filter((name) => !untrackedFiles.has(name));
  const missingAll = expected.filter((file) => !matched.has(file));
  const allowedMissing = missingAll.filter((file) => allowedUncovered.has(file));
  const missing = missingAll.filter((file) => !allowedUncovered.has(file));
  // 0% 行同样要看白名单：白名单文件的「存在性」已经豁免，覆盖率为 0 也就不再单独报。
  const zeroLine = resolved
    .filter((entry) => entry.files.length === 1 && entry.row.linePercent === 0)
    .map((entry) => entry.files[0])
    .filter((file) => !allowedUncovered.has(file));
  // 白名单条目必须属于本 scope：范围外的条目既不会被预算统计，又会把
  // `minimumReported` 悄悄降一格 —— 等于凭空给自己发一张免检券。
  const strayAllowed = [...allowedUncovered.keys()].filter((file) => !expected.includes(file));

  return {
    rows,
    rowCount: rows.length,
    minimumReported: expected.filter((file) => !allowedUncovered.has(file)).length,
    strayAllowed,
    missingAll,
    allowedMissing,
    missing,
    ambiguous,
    unmatched,
    untracked,
    zeroLine,
  };
};

/** 把判定结果翻译成人类可读的失败清单；空数组即通过。 */
const describeFailures = (state) => {
  const failures = [];
  if (state.missing.length > 0) {
    failures.push(
      '以下文件没有被任何测试加载（不会计入覆盖率分母）：\n' +
        state.missing.map((file) => `  - ${file}`).join('\n') +
        '\n如果确实无法在 Node 里加载，把它登记进该 scope 的 allowedUncovered 并写明理由。'
    );
  }
  if (state.ambiguous.length > 0) {
    failures.push(
      '以下报告行只给出路径后缀，却对应多个生产文件（同名遮蔽，无法判定覆盖率归属）：\n' +
        state.ambiguous
          .map((entry) => `  - ${entry.row.name} → ${entry.files.join(' / ')}`)
          .join('\n') +
        '\n给同名文件改名，或改成完整相对路径后再放行。'
    );
  }
  if (state.unmatched.length > 0) {
    failures.push(
      '报告里出现了不属于本 scope 的文件行（分母被范围外文件污染，门槛会被它们拉偏）：' +
        NEWLINE +
        state.unmatched.map((name) => `  - ${name}`).join(NEWLINE) +
        NEWLINE +
        '把它们加进该 scope 的 coverageExclude，或确认它们本来就该由另一个 scope 统计。'
    );
  }
  if (state.strayAllowed.length > 0) {
    failures.push(
      '以下白名单条目不属于本 scope（它既不在预算里，又会让「报告行数下限」凭空减少）：' +
        NEWLINE +
        state.strayAllowed.map((file) => `  - ${file}`).join(NEWLINE) +
        NEWLINE +
        '把条目移到它真正的 scope，或删掉。'
    );
  }
  if (state.zeroLine.length > 0) {
    failures.push(
      '以下文件进了分母但 line 覆盖率为 0%（等于没有回归证据）：\n' +
        state.zeroLine.map((file) => `  - ${file}`).join('\n')
    );
  }
  // 第二道校验：报告行数必须覆盖「期望文件 - 白名单」。解析规则被上游输出格式改动
  // 打破时，这一条会直接失败，而不是安静地漏掉一批文件。
  if (state.rowCount > 0 && state.rowCount < state.minimumReported) {
    failures.push(
      `报告只出现 ${state.rowCount} 行，少于期望的 ${state.minimumReported} 行（解析规则可能已失效）`
    );
  }
  return failures;
};

/**
 * 白名单理由的机械校验：理由要够长，且里面引用的测试文件必须真实存在（查工作树，
 * 含未跟踪文件）。理由里写「已有单测 X」而 X 不存在，是最容易混过去的假理由。
 */
const auditAllowlistReason = ({ reason, knownPaths }) => {
  const failures = [];
  if (typeof reason !== 'string' || reason.trim().length < 20) {
    failures.push('理由太短，写清楚真实约束（为什么它不能在 Node 里被测）');
  }
  for (const referenced of reason.match(/[\w./-]+\.test\.tsx?/g) ?? []) {
    if (!knownPaths.has(referenced)) {
      failures.push(`理由引用了不存在的测试文件 ${referenced}`);
    }
  }
  return failures;
};

export {
  NEWLINE,
  SCOPES,
  listTrackedSources,
  listKnownPaths,
  parseReport,
  parseAggregate,
  evaluateThresholds,
  countSourceLines,
  evaluateAllowlistBudget,
  formatAllowlistBudget,
  inspect,
  describeFailures,
  auditAllowlistReason,
};

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

const main = () => {
  const scopeName = readArg('scope', 'services');
  const scope = SCOPES[scopeName];
  if (!scope) {
    console.error(
      `check-coverage-scope: 未知 scope「${scopeName}」，可用值：${Object.keys(SCOPES).join(' | ')}`
    );
    process.exit(2);
  }

  const thresholds = {
    minLines: Number(readArg('min-lines', scope.defaults.minLines)),
    minBranches: Number(readArg('min-branches', scope.defaults.minBranches)),
    minFunctions: Number(readArg('min-functions', scope.defaults.minFunctions)),
  };

  const expected = scope.listFiles();
  if (expected.length === 0) {
    console.error('check-coverage-scope: git 没有列出任何源文件，检查命令是否在仓库根执行');
    process.exit(2);
  }

  // 白名单预算：条目数 + 被排除行数占比。两个上限都在真实树上判，和白名单本身一起
  // 构成「这块到底还有多少在门禁里」的答案。
  const allowlistBudgetReport = evaluateAllowlistBudget({
    entries: expected
      .filter((file) => scope.allowedUncovered.has(file))
      .map((file) => ({ file, lines: countSourceLines(file) })),
    totalLines: expected.reduce((sum, file) => sum + countSourceLines(file), 0),
    budget: scope.allowlistBudget,
  });

  /**
   * 跑一次覆盖率。`coverageExclude` 决定哪些范围外文件不进报告——这同时决定了
   * 「all files」汇总行的口径，所以门槛必须建立在排除后的报告上。
   * node:test 自己的阈值在这里一律置 0：门槛判定由下面的 evaluateThresholds 负责，
   * 否则它又会作用在混合分母上（组件掉到 51.8% 仍能过 60% 的老问题）。
   */
  const runSuite = (coverageExclude) =>
    spawnSync(process.execPath, ['./scripts/run-node-tests.mjs', ...scope.suiteTargets], {
      cwd: root,
      encoding: 'utf8',
      // 刻意不传 `--test-coverage-include`：它在 Node 22.12 的 CI 上会让子进程直接退出、
      // 一行报告都留不下（本地 Node 24 才复现得了差异）。include 只是报告过滤器，不会把
      // 未加载的文件补进分母；分母的完整性由下面的 git 清单对比保证。
      env: {
        ...process.env,
        NODE_TEST_COVERAGE: '1',
        NODE_TEST_COVERAGE_INCLUDE: '',
        NODE_TEST_COVERAGE_EXCLUDE: coverageExclude.join(','),
        NODE_TEST_COVERAGE_MIN_LINES: '0',
        NODE_TEST_COVERAGE_MIN_BRANCHES: '0',
        NODE_TEST_COVERAGE_MIN_FUNCTIONS: '0',
      },
    });

  const scopeRun = runSuite(scope.coverageExclude);
  const scopeOutput = `${scopeRun.stdout ?? ''}${NEWLINE}${scopeRun.stderr ?? ''}`;
  const rows = parseReport(scopeOutput);
  const aggregate = parseAggregate(scopeOutput);
  const trackedEverywhere = new Set(listTrackedSources(['.']));
  const untrackedFiles = new Set(
    rows
      .map((row) => row.name)
      .filter((name) => !trackedEverywhere.has(name) && existsSync(path.join(root, name)))
  );
  const state = inspect({
    expected,
    rows,
    allowedUncovered: scope.allowedUncovered,
    untrackedFiles,
  });

  // 子进程如果连一行报告都没产出，先说清楚这一点：否则会把「测试没跑起来」误报成
  // 「所有文件都没被加载」，上一版就因此在 CI 上给出过误导性的 108 文件全缺清单。
  if (state.rowCount === 0) {
    console.error('check-coverage-scope: 覆盖率报告里没有任何文件行，测试进程很可能在产出报告前就退出了');
    console.error(
      `  子进程退出码: ${scopeRun.status ?? 'null'}${scopeRun.signal ? `，信号: ${scopeRun.signal}` : ''}`
    );
    if (scopeRun.stdout) process.stdout.write(scopeRun.stdout.slice(-6000));
    if (scopeRun.stderr) process.stderr.write(scopeRun.stderr.slice(-6000));
    process.exit(1);
  }

  console.log(
    `check-coverage-scope[${scopeName}]: ${expected.length} 个生产源文件（${scope.title}），报告里出现 ${state.rowCount} 行` +
      (state.allowedMissing.length > 0 ? `，已知例外 ${state.allowedMissing.length} 个` : '')
  );

  for (const file of state.allowedMissing) {
    console.log(`  ~ ${file}（例外：${scope.allowedUncovered.get(file)}）`);
  }
  for (const file of state.untracked) {
    console.log(`  ! ${file}（工作树新增、尚未被 git 跟踪：本次不参与判定，提交后自动进入分母）`);
  }

  console.log(
    `check-coverage-scope[${scopeName}]: scope 内覆盖率 ${formatAggregate(aggregate)}（门槛 行 ${thresholds.minLines}% / 分支 ${thresholds.minBranches}% / 函数 ${thresholds.minFunctions}%）`
  );
  console.log(
    `check-coverage-scope[${scopeName}]: ${formatAllowlistBudget(allowlistBudgetReport, scope.allowlistBudget)}`
  );

  // 混合口径只作为参考数字打印：它把范围外文件也算进分母，曾经让「组件 60%」变成
  // 混合分母的 60%。成功输出里同时给出两个数字，避免下一个人再被它误导。
  if (scope.coverageExclude.length > 0) {
    const mixedRun = runSuite([]);
    const mixedAggregate = parseAggregate(`${mixedRun.stdout ?? ''}${NEWLINE}${mixedRun.stderr ?? ''}`);
    console.log(
      mixedAggregate
        ? `check-coverage-scope[${scopeName}]: 混合口径（含 ${scope.coverageExclude.join(' / ')} 里被顺带加载的文件）${formatAggregate(mixedAggregate)} —— 仅作参考，不参与判定`
        : `check-coverage-scope[${scopeName}]: 混合口径报告没有产出汇总行，跳过这行参考数字`
    );
  }

  const failures = [
    ...describeFailures(state),
    ...allowlistBudgetReport.entryFailures,
    ...allowlistBudgetReport.shareFailures,
    ...evaluateThresholds({ aggregate, thresholds }),
  ];
  if (failures.length > 0) {
    for (const failure of failures) console.error(`check-coverage-scope: ${failure}`);
  }

  // 阈值已经由 evaluateThresholds 判定，这里剩下的非零退出码只可能来自测试失败。
  const testFailure = scopeRun.status !== 0;
  if (testFailure && failures.length === 0) {
    console.error(`check-coverage-scope: 覆盖率运行时测试进程失败（退出码 ${scopeRun.status ?? 'null'}）`);
    if (scopeRun.stdout) process.stdout.write(scopeRun.stdout.slice(-4000));
    if (scopeRun.stderr) process.stderr.write(scopeRun.stderr.slice(-4000));
  }

  if (failures.length > 0 || testFailure) process.exit(1);
  console.log(
    `check-coverage-scope[${scopeName}]: OK —— 分母只含本 scope 的源文件（0% 的也已排查），门槛按 scope 汇总行判定通过`
  );
};

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main();
}
