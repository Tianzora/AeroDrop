// 组件测试的加载层别名：把「只在浏览器里做视觉效果」的大 barrel 依赖换成本地
// 极简实现。真实入口在 tsx 下要逐文件转译（motion/react ≈34s/进程，
// @hugeicons/core-free-icons ≈81s/进程，后者共 131MB），是组件测试慢的全部原因。
//
// 只做 specifier → 本地 stub 的映射；其余解析一律交回默认/tsx 的钩子。
const STUB_MODULES = new Map([
  ['motion/react', './motion-react.mjs'],
  ['@hugeicons/react', './hugeicons-react.mjs'],
  ['@hugeicons/core-free-icons', './hugeicons-core-free-icons.mjs'],
  // Workers 运行时模块：Node 里不存在，但 worker 编排测试需要 import src/worker.ts。
  ['cloudflare:workers', './cloudflare-workers.mjs'],
]);

const stubUrl = (relative) => new URL(relative, import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  const stub = STUB_MODULES.get(specifier);
  if (stub) {
    return { url: stubUrl(stub), shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

// `.css` 导入只在 Vite/浏览器构建里生效；Node 直跑 TSX 时它仅供副作用，
// 这里短路成空模块，避免默认加载器抛 ERR_UNKNOWN_FILE_EXTENSION。
// 组件测试只断言 DOM 结构，不关心样式表产物。
//
// `import.meta.env` 同理：它由 Vite 注入，tsx 直跑时是 undefined，读取 `.DEV`
// 会抛 TypeError。Sender 在组件体内读它，导致整个组件在 Node 里无法被测试加载。
// 这里统一替换成 `globalThis.__AERODROP_TEST_VITE_ENV__`（默认 { DEV: false }），
// 与 Vite 生产构建的取值一致；测试需要时可以显式覆盖。
const VITE_ENV_PATTERN = /import\.meta\.env\b/g;
const VITE_ENV_SHIM = '(globalThis.__AERODROP_TEST_VITE_ENV__ ??= { DEV: false })';

export async function load(url, context, nextLoad) {
  if (url.endsWith('.css')) {
    return { format: 'module', source: '', shortCircuit: true };
  }
  const result = await nextLoad(url, context);
  const source = result.source instanceof Uint8Array
    ? new TextDecoder().decode(result.source)
    : result.source;
  if (
    typeof source === 'string' &&
    !url.includes('/node_modules/') &&
    source.includes('import.meta.env')
  ) {
    return { ...result, source: source.replace(VITE_ENV_PATTERN, VITE_ENV_SHIM) };
  }
  return result;
}
