/**
 * Measures main-thread long tasks (>50ms) and rAF frame gaps on both pages
 * while a real P2P transfer runs against a local Worker preview.
 *
 * Prerequisite: `npm run preview` on a real Worker. Defaults to :8787; pass
 * `--base-url=http://127.0.0.1:8788` when 8787 is taken.
 *
 * Usage:
 *   node scripts/bench/ui-longtasks.mjs --bytes=33554432 --runs=3 --json=.perf/ui.json
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { chromium } from '@playwright/test';

const args = process.argv.slice(2);
const readArg = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : fallback;
};
const BASE_URL = readArg('--base-url', 'http://127.0.0.1:8787');
const BYTES = Number(readArg('--bytes', 32 * 1024 * 1024));
const RUNS = Number(readArg('--runs', 3));
const JSON_OUT = readArg('--json', null);

const createShareCode = () => String(Math.floor(100_000 + Math.random() * 900_000));

const createPayload = () => {
  const bytes = Buffer.allocUnsafe(BYTES);
  for (let offset = 0; offset < bytes.length; offset += 1) {
    bytes[offset] = (offset * 31 + (offset >>> 8) + 17) & 0xff;
  }
  return bytes;
};

const INIT = () => {
  const state = {
    longTasks: [],
    raf: null,
    t0: 0,
  };
  window.__AERODROP_PERF__ = state;
  if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        state.longTasks.push({ start: entry.startTime, duration: entry.duration });
      }
    }).observe({ entryTypes: ['longtask'] });
  }
  window.__AERODROP_PERF_START__ = () => {
    state.t0 = performance.now();
    const raf = { frames: 0, last: state.t0, gaps: [], active: true };
    const tick = (now) => {
      if (!raf.active) return;
      raf.frames += 1;
      raf.gaps.push(now - raf.last);
      raf.last = now;
      requestAnimationFrame(tick);
    };
    state.raf = raf;
    requestAnimationFrame(tick);
    return state.t0;
  };
  window.__AERODROP_PERF_STOP__ = () => {
    state.raf.active = false;
    const gaps = state.raf.gaps;
    const tasks = state.longTasks.filter((entry) => entry.start >= state.t0);
    return {
      longTasks: tasks.length,
      longTaskMs: tasks.reduce((sum, entry) => sum + entry.duration, 0),
      worstLongTaskMs: tasks.reduce((max, entry) => Math.max(max, entry.duration), 0),
      frames: state.raf.frames,
      worstGapMs: gaps.reduce((max, gap) => Math.max(max, gap), 0),
      gapsOver50Ms: gaps.filter((gap) => gap > 50).length,
    };
  };
};

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

const runOnce = async (browser, payload, runIndex) => {
  const shareCode = createShareCode();
  const senderContext = await browser.newContext();
  const receiverContext = await browser.newContext();
  await Promise.all([
    senderContext.addInitScript(INIT),
    receiverContext.addInitScript(INIT),
  ]);
  try {
    const sender = await senderContext.newPage();
    const receiver = await receiverContext.newPage();
    await Promise.all([sender.goto(BASE_URL), receiver.goto(BASE_URL)]);

    await sender.locator('#file-upload').setInputFiles({
      name: `aerodrop-perf-${runIndex}.bin`,
      mimeType: 'application/octet-stream',
      buffer: payload,
    });
    await sender.locator('input[type="text"][inputmode="numeric"]').fill(shareCode);
    await sender.getByRole('button', { name: '创建分享' }).click();
    await sender.getByText(shareCode, { exact: true }).waitFor({ state: 'visible', timeout: 20_000 });

    await receiver.getByRole('button', { name: '接收' }).click();
    await receiver.locator('input[type="text"]').fill(shareCode);
    const accept = receiver.getByRole('button', { name: /确认并下载|继续下载/ });
    await accept.waitFor({ state: 'visible', timeout: 45_000 });

    const downloadPromise = receiver.waitForEvent('download', { timeout: 120_000 });
    const t0 = await Promise.all([
      sender.evaluate(() => window.__AERODROP_PERF_START__()),
      receiver.evaluate(() => window.__AERODROP_PERF_START__()),
    ]);
    const startedAt = performance.now();
    await accept.click();
    const download = await downloadPromise;
    const wallMs = performance.now() - startedAt;
    const downloadPath = await download.path();
    if (!downloadPath) throw new Error('receiver produced no download file');
    const { readFile } = await import('node:fs/promises');
    const received = await readFile(downloadPath);

    const [senderMetrics, receiverMetrics] = await Promise.all([
      sender.evaluate(() => window.__AERODROP_PERF_STOP__()),
      receiver.evaluate(() => window.__AERODROP_PERF_STOP__()),
    ]);
    const integrity = received.length === BYTES && sha256(received) === sha256(payload);
    const route = await receiver.evaluate(() => {
      const metrics = window.__AERODROP_CONN_METRICS__ ?? [];
      return metrics.filter((entry) => entry.event === 'ice_route').at(-1)?.data ?? null;
    });
    return { run: runIndex, wallMs, integrity, route, sender: senderMetrics, receiver: receiverMetrics };
  } finally {
    await Promise.all([senderContext.close(), receiverContext.close()]);
  }
};

const browser = await chromium.launch({
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    '--allow-loopback-in-peer-connection',
    '--force-webrtc-ip-handling-policy=default',
  ],
});

try {
  const results = [];
  for (let runIndex = 1; runIndex <= RUNS; runIndex += 1) {
    const payload = createPayload();
    const result = await runOnce(browser, payload, runIndex);
    results.push(result);
    console.log(
      `run ${runIndex}/${RUNS}  ${(BYTES / 1_000_000 / (result.wallMs / 1000)).toFixed(2)} MB/s  ` +
        `wall ${result.wallMs.toFixed(0)}ms  ` +
        `sender long>50=${result.sender.longTasks} worst ${result.sender.worstLongTaskMs.toFixed(0)}ms  ` +
        `receiver long>50=${result.receiver.longTasks} worst ${result.receiver.worstLongTaskMs.toFixed(0)}ms  ` +
        `route ${result.route?.pathType ?? '?'}/${result.route?.localCandidateType ?? '?'}->${result.route?.remoteCandidateType ?? '?'}  ` +
        `integrity ${result.integrity ? 'ok' : 'FAILED'}`,
    );
    if (!result.integrity) throw new Error(`run ${runIndex}: integrity failed`);
  }
  const summary = {
    bytes: BYTES,
    runs: RUNS,
    results,
  };
  if (JSON_OUT) {
    mkdirSync(dirname(JSON_OUT), { recursive: true });
    writeFileSync(JSON_OUT, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`wrote ${JSON_OUT}`);
  }
} finally {
  await browser.close();
}
// Playwright keeps the driver socket alive after close in some Windows runs.
process.exit(0);
