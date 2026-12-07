/**
 * AeroDrop transfer throughput benchmark.
 *
 * Runs the real send/receive pipeline modules (chunk reader -> send loop ->
 * simulated SCTP/DataChannel -> receiver writer + CRC -> credit ACKs) against
 * a simulated FIFO link with configurable RTT and bandwidth.
 *
 * What is measured: app-side chunking, credit/backpressure loop, receiver
 * reassembly + CRC + write batching.
 * What is NOT measured: the real SCTP stack, DTLS-SRTP encryption, disk I/O,
 * and browser scheduler. Numbers are an app-pipeline upper bound, not a
 * promise about a specific network path.
 *
 * Usage:
 *   node --import tsx scripts/bench/transfer-throughput.mjs
 *   node --import tsx scripts/bench/transfer-throughput.mjs --quick
 *   node --import tsx scripts/bench/transfer-throughput.mjs --json=.perf/before.json
 *
 * Sensitivity knobs (to evaluate a candidate change before touching the app):
 *   --window-bytes=4194304   receive credit window (default: RECEIVE_WINDOW_BYTES)
 *   --flush-bytes=262144     receiver write batch + immediate-ACK granularity
 *   --repeat=3               run every scenario N times, report the median
 *   --micro                  only measure the per-MB cost of the hot components
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`${name}=`));
  return hit ? Number(hit.slice(name.length + 1)) : fallback;
};

const { runSendFileSequence } = await import('../../services/send/sendFileSequence.ts');
const { ReceiveCreditGate } = await import('../../services/send/receiveCredit.ts');
const { createReceiveStreamingWriter } = await import('../../services/receive/streamingWriter.ts');
const { createCrc32Hasher } = await import('../../services/crc32WorkerClient.ts');
const { deriveAdaptiveFlow } = await import('../../services/transfer/adaptiveFlow.ts');
const { TRANSFER_CONFIG } = await import('../../constants/transfer.ts');

const MiB = 1024 * 1024;
const MB = 1_000_000;
const KiB = 1024;

const QUICK = flag('--quick');
const LOOPBACK_BYTES = option('--loopback-size', QUICK ? 4 * MiB : 16 * MiB);
const ONLY = args.find((a) => a.startsWith('--only='))?.slice('--only='.length) ?? null;
const JSON_OUT = args.find((a) => a.startsWith('--json='))?.slice('--json='.length) ?? null;
const WINDOW_BYTES = option('--window-bytes', TRANSFER_CONFIG.RECEIVE_WINDOW_BYTES);
const FLUSH_BYTES = option('--flush-bytes', TRANSFER_CONFIG.WRITE_BATCH_BYTES);
const REPEAT = Math.max(1, Math.floor(option('--repeat', 1)));
const SEND_TIMEOUT_MS = 120_000;

/** FIFO link with serialization delay; one direction (sender -> receiver). */
class SimLinkDirection {
  constructor({ latencyMs, bitsPerSecond }) {
    this.latencyMs = latencyMs;
    this.bitsPerSecond = bitsPerSecond;
    this.freeAt = 0;
    this.queue = [];
    this.timer = null;
    this.startTimers = new Set();
    this.bytesPending = 0;
  }

  enqueue(bytes, deliver, onTransmitStart) {
    const now = performance.now();
    const serializationMs =
      this.bitsPerSecond === Infinity ? 0 : (bytes * 8 * 1000) / this.bitsPerSecond;
    const transmitStartAt = Math.max(now, this.freeAt);
    this.freeAt = transmitStartAt + serializationMs;
    if (onTransmitStart) {
      const startTimer = setTimeout(() => {
        this.startTimers.delete(startTimer);
        onTransmitStart();
      }, Math.max(0, transmitStartAt - now));
      this.startTimers.add(startTimer);
    }
    const entry = { deliverAt: this.freeAt + this.latencyMs, bytes, deliver };
    this.queue.push(entry);
    this.bytesPending += bytes;
    this.schedule();
  }

  schedule() {
    if (this.timer || this.queue.length === 0) return;
    const head = this.queue[0];
    const delay = Math.max(0, head.deliverAt - performance.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      const now = performance.now();
      while (this.queue.length > 0 && this.queue[0].deliverAt <= now + 0.5) {
        const entry = this.queue.shift();
        this.bytesPending -= entry.bytes;
        entry.deliver(entry.bytes);
      }
      this.schedule();
    }, delay);
  }

  stop() {
    for (const timer of this.startTimers) clearTimeout(timer);
    this.startTimers.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
    this.bytesPending = 0;
  }

  /** Resolve once every queued frame has been delivered. */
  drain() {
    return new Promise((resolve) => {
      const check = () => {
        if (this.queue.length === 0) resolve();
        else setTimeout(check, 5);
      };
      check();
    });
  }
}

class FakeDataChannel {
  constructor() {
    this.readyState = 'open';
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 0;
    this.listeners = new Map();
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  setBuffered(bytes) {
    const before = this.bufferedAmount;
    this.bufferedAmount = bytes;
    if (before > this.bufferedAmountLowThreshold && bytes <= this.bufferedAmountLowThreshold) {
      this.emit('bufferedamountlow');
    }
  }
  emit(type) {
    for (const fn of this.listeners.get(type) ?? []) fn({ type });
  }
}

class FakeConnection {
  constructor({ peer, link, dataChannel }) {
    this.peer = peer;
    this.open = true;
    this.dataChannel = dataChannel;
    this.link = link;
    this.peerConnection = {
      connectionState: 'connected',
      sctp: { maxMessageSize: 256 * 1024 },
      getStats: async () => new Map(),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    this.controlMessages = [];
    this.onControl = null;
  }
  send(payload) {
    if (!this.open) throw new Error('closed');
    if (typeof payload === 'string' || ArrayBuffer.isView(payload) || payload instanceof ArrayBuffer) {
      const view = payload instanceof ArrayBuffer ? new Uint8Array(payload) : payload;
      // Real SCTP copies user data before returning; do the same so the
      // sender's reused 32 MiB read buffer cannot mutate in-flight chunks.
      const copy = new Uint8Array(view.byteLength);
      copy.set(view);
      // Watch out: real DataChannel.bufferedAmount drops as the transport
      // hands bytes to the wire, not when the peer receives them. Model the
      // decrement at serialization start so the backpressure cap is not
      // conflated with bytes-in-flight.
      const bytes = copy.byteLength;
      this.link.enqueue(
        bytes,
        () => this.onDeliver?.(copy),
        () => this.dataChannel.setBuffered(Math.max(0, this.dataChannel.bufferedAmount - bytes)),
      );
      this.dataChannel.setBuffered(this.dataChannel.bufferedAmount + copy.byteLength);
      return;
    }
    this.controlMessages.push(payload);
    this.onControl?.(payload);
  }
  close() {
    this.open = false;
    this.dataChannel.readyState = 'closed';
  }
}

const createEmptySendState = (peer, receiveCredit) => ({
  peerTransferEpoch: new Map([[peer, 0]]),
  activeSendingPeers: new Set(),
  activeSendConn: new Map(),
  pendingSendPeers: new Set(),
  activeConnections: new Set(),
  peerAdaptiveFlow: new Map(),
  peerNegotiatedChunkCap: new Map(),
  peerReceiveCredit: new Map([[peer, receiveCredit]]),
  peerHasProgressSync: new Set(),
  peerSyncStartAt: new Map(),
  peerSyncBaseBytes: new Map(),
  peerProgress: new Map(),
  peerRealtimeSpeed: new Map(),
  peerAverageSpeed: new Map(),
  peerTransferredBytes: new Map(),
  peerTotalBytes: new Map(),
  peerAwaitingFinalizeAck: new Set(),
});

const runScenario = async (scenario) => {
  const totalBytes = scenario.bytes;
  const payload = new Uint8Array(totalBytes);
  for (let i = 0; i < totalBytes; i += 4096) payload[i] = i & 0xff;
  const file = new File([payload], 'bench.bin', { type: 'application/octet-stream' });

  const up = new SimLinkDirection({
    latencyMs: scenario.rttMs / 2,
    bitsPerSecond: scenario.bitsPerSecond,
  });
  const down = new SimLinkDirection({
    latencyMs: scenario.rttMs / 2,
    bitsPerSecond: Infinity,
  });
  const dataChannel = new FakeDataChannel();
  const conn = new FakeConnection({ peer: 'bench-peer', link: up, dataChannel });

  const writer = createReceiveStreamingWriter({
    flushThresholdBytes: FLUSH_BYTES,
    maxPendingBytes: TRANSFER_CONFIG.MAX_PENDING_WRITE_BYTES,
  });
  let writtenBytes = 0;
  writer.attachTarget({
    kind: 'native-fs',
    write: async (chunk) => {
      writtenBytes += chunk.byteLength;
      // Model a syscall boundary without pretending to measure disk speed.
      await new Promise((resolve) => setImmediate(resolve));
    },
    close: async () => {},
  });

  const receiveHasher = createCrc32Hasher('bench-receiver');
  const credit = new ReceiveCreditGate(totalBytes, 0, WINDOW_BYTES);
  let committed = 0;
  let lastAckBytes = 0;
  let ackTimer = null;
  let receiverChain = Promise.resolve();
  let receivedBytes = 0;
  let firstChunkAt = null;
  const startedAt = performance.now();

  const sendProgress = () => {
    committed = writer.getCommittedBytes();
    if (committed <= lastAckBytes) return;
    lastAckBytes = committed;
    down.enqueue(64, () => {
      credit.update(committed, WINDOW_BYTES, totalBytes);
    });
  };
  const scheduleProgress = () => {
    committed = writer.getCommittedBytes();
    if (committed - lastAckBytes >= FLUSH_BYTES) {
      sendProgress();
      return;
    }
    if (ackTimer !== null) return;
    ackTimer = setTimeout(() => {
      ackTimer = null;
      sendProgress();
    }, 50);
  };

  conn.onDeliver = (chunk) => {
    if (firstChunkAt === null) firstChunkAt = performance.now();
    receivedBytes += chunk.byteLength;
    receiverChain = receiverChain
      .then(async () => {
        receiveHasher.update(chunk);
        await writer.enqueueChunk(chunk);
        scheduleProgress();
      })
      .catch((error) => {
        console.error('receiver failure', error);
      });
  };

  const state = createEmptySendState('bench-peer', credit);
  const route =
    scenario.route === 'lan'
      ? { isLan: true, isRelay: false, protocol: 'udp' }
      : { isLan: false, isRelay: false, protocol: 'udp' };
  const refreshConnectionStats = () => {
    state.peerAdaptiveFlow.set('bench-peer', {
      ...deriveAdaptiveFlow(route, { rttMs: scenario.rttMs, lossPct: 0, availableOutgoingBitrate: scenario.bitsPerSecond }, 256 * 1024),
      lastUpdatedAt: Date.now(),
      metrics: { rttMs: scenario.rttMs, lossPct: 0, availableOutgoingBitrate: scenario.bitsPerSecond },
    });
  };

  const histogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  let longTasks = 0;
  let worstGapMs = 0;
  let lastTick = performance.now();
  const sampler = setInterval(() => {
    const now = performance.now();
    const gap = now - lastTick - 5;
    lastTick = now;
    if (gap > worstGapMs) worstGapMs = gap;
    if (gap > 50) longTasks += 1;
  }, 5);

  const cpuBefore = process.cpuUsage();
  let hashFromSender = null;
  conn.onControl = (message) => {
    if (message?.type === 'FILE_COMPLETE') hashFromSender = message.payload.fileHash;
  };

  await runSendFileSequence({
    conn,
    files: [file],
    sessionId: 1,
    getSessionId: () => 1,
    peerEpoch: 0,
    state,
    decodeFileName: (name) => name,
    notify: () => {},
    refreshConnectionStats,
    setCurrentFileIndex: () => {},
    getTelemetry: () => null,
    getPeerName: () => 'bench-peer',
    incrementActiveTransfers: () => {},
    decrementActiveTransfers: () => {},
  });
  // The sender stops once its own buffers look drained; the last frames may
  // still be in flight on the simulated link. Flush before summing writes.
  await up.drain();
  await down.drain();
  await receiverChain;
  await writer.awaitIdle();
  const elapsedMs = performance.now() - startedAt;
  const cpu = process.cpuUsage(cpuBefore);
  clearInterval(sampler);
  histogram.disable();
  await writer.finalize();
  const hashFromReceiver = await receiveHasher.finalizeHex();
  receiveHasher.terminate();
  if (ackTimer !== null) clearTimeout(ackTimer);
  up.stop();
  down.stop();

  const cpuMs = (cpu.user + cpu.system) / 1000;
  const seconds = elapsedMs / 1000;
  const result = {
    name: scenario.name,
    rttMs: scenario.rttMs,
    mbpsCap: scenario.bitsPerSecond === Infinity ? null : scenario.bitsPerSecond / 1e6,
    route: scenario.route,
    bytes: totalBytes,
    mbps: totalBytes / MB / seconds,
    firstByteMs: firstChunkAt === null ? null : firstChunkAt - startedAt,
    elapsedMs,
    cpuMsPerMb: cpuMs / (totalBytes / MB),
    longTasks,
    worstGapMs: Math.round(worstGapMs),
    eventLoopP99Ms: histogram.percentile(99) / 1e6,
    integrity: hashFromSender === hashFromReceiver && writtenBytes === totalBytes,
    writtenBytes,
  };
  if (!result.integrity) {
    throw new Error(
      `${scenario.name}: integrity failed (sent ${totalBytes}, written ${writtenBytes}, hash ${hashFromSender} vs ${hashFromReceiver})`,
    );
  }
  return result;
};

const mbps = (m) => (m === null ? null : m * 1_000_000);

if (flag('--micro')) {
  // Isolated cost of each suspected hotspot in this Node harness. These are
  // the exact operations the browser performs per chunk, but memory bandwidth
  // and the CRC path differ in V8-in-Chromium; treat them as relative ranking.
  const SAMPLE_BYTES = 64 * MiB;
  const timeSync = (label, fn) => {
    const cpuBefore = process.cpuUsage();
    const startedAt = performance.now();
    fn();
    const elapsedMs = performance.now() - startedAt;
    const cpu = process.cpuUsage(cpuBefore);
    const perMb = ((cpu.user + cpu.system) / 1000) / (SAMPLE_BYTES / MB);
    console.log(
      `${label.padEnd(28)} wall ${elapsedMs.toFixed(1).padStart(8)}ms  ` +
        `cpu ${perMb.toFixed(3).padStart(6)} ms/MB`,
    );
  };

  const chunk = new Uint8Array(64 * KiB);
  chunk.fill(7);
  const chunksPerMb = 16;

  timeSync('receiver flushBatch copy', () => {
    for (let batch = 0; batch < SAMPLE_BYTES / MiB; batch += 1) {
      const combined = new Uint8Array(MiB);
      let offset = 0;
      for (let i = 0; i < chunksPerMb; i += 1) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
  });

  const hasher = createCrc32Hasher('micro');
  timeSync('crc32 update (sync path)', () => {
    for (let i = 0; i < SAMPLE_BYTES / chunk.byteLength; i += 1) hasher.update(chunk);
  });
  hasher.finalizeHex();
  hasher.terminate();

  timeSync('crc32 worker copy+merge', () => {
    // Browser worker path: copy every chunk, merge into a 2 MiB transfer buffer.
    const pending = [];
    let pendingBytes = 0;
    for (let i = 0; i < SAMPLE_BYTES / chunk.byteLength; i += 1) {
      const copied = new Uint8Array(chunk.byteLength);
      copied.set(chunk);
      pending.push(copied);
      pendingBytes += copied.byteLength;
      if (pendingBytes >= 2 * MiB) {
        const merged = new Uint8Array(pendingBytes);
        let offset = 0;
        for (const item of pending) {
          merged.set(item, offset);
          offset += item.byteLength;
        }
        pending.length = 0;
        pendingBytes = 0;
      }
    }
  });
  process.exit(0);
}

const SCENARIOS = [];
for (const rtt of [0, 20, 50, 100]) {
  SCENARIOS.push({
    name: rtt === 0 ? 'loopback' : `rtt-${rtt}-unbounded`,
    rttMs: rtt,
    bitsPerSecond: Infinity,
    route: rtt === 0 ? 'lan' : 'wan',
    bytes: LOOPBACK_BYTES,
  });
}
for (const cap of [1, 10, 50]) {
  for (const rtt of [20, 50, 100]) {
    // Size each capped run to a few seconds of wire time so startup ramp does
    // not dominate the throughput figure.
    const linkBytes = QUICK
      ? (cap === 50 ? 2 : 1) * MiB
      : (cap === 1 ? 2 : cap === 10 ? 4 : 8) * MiB;
    SCENARIOS.push({
      name: `${cap}mbps-rtt-${rtt}`,
      rttMs: rtt,
      bitsPerSecond: mbps(cap),
      route: 'wan',
      bytes: option('--link-size', linkBytes),
    });
  }
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};

// cpuMsPerMb and worstGapMs are process/event-loop samples, not browser main
// thread metrics; they are reported to show relative cost, not absolute limits.
const summarizeRuns = (runs) => {
  if (runs.length === 1) return runs[0];
  const first = runs[0];
  return {
    ...first,
    mbps: median(runs.map((r) => r.mbps)),
    firstByteMs: median(runs.map((r) => r.firstByteMs)),
    elapsedMs: median(runs.map((r) => r.elapsedMs)),
    cpuMsPerMb: median(runs.map((r) => r.cpuMsPerMb)),
    longTasks: median(runs.map((r) => r.longTasks)),
    worstGapMs: median(runs.map((r) => r.worstGapMs)),
    eventLoopP99Ms: median(runs.map((r) => r.eventLoopP99Ms)),
    integrity: runs.every((r) => r.integrity),
    samples: runs.map((r) => ({
      mbps: r.mbps,
      firstByteMs: r.firstByteMs,
      cpuMsPerMb: r.cpuMsPerMb,
    })),
  };
};

const results = [];
console.log('scenario                 RTT   cap      MB/s   first-byte  cpu ms/MB  long>50  worst gap  integrity');
for (const scenario of SCENARIOS) {
  if (ONLY && !scenario.name.includes(ONLY)) continue;
  const runs = [];
  for (let i = 0; i < REPEAT; i += 1) {
    if (REPEAT > 1) process.stdout.write(`  ${scenario.name} run ${i + 1}/${REPEAT}\n`);
    runs.push(await runScenario(scenario));
  }
  const result = summarizeRuns(runs);
  results.push(result);
  console.log(
    [
      result.name.padEnd(24),
      String(result.rttMs).padStart(3),
      String(result.mbpsCap ?? '∞').padStart(6),
      result.mbps.toFixed(2).padStart(9),
      `${Math.round(result.firstByteMs)}ms`.padStart(10),
      result.cpuMsPerMb.toFixed(2).padStart(9),
      String(result.longTasks).padStart(7),
      `${result.worstGapMs}ms`.padStart(10),
      result.integrity ? 'ok' : 'FAIL',
    ].join(' '),
  );
  if (REPEAT > 1) {
    const mbpsValues = runs.map((r) => r.mbps);
    const firstByteValues = runs.map((r) => r.firstByteMs);
    console.log(
      `  ↳ n=${REPEAT} MB/s ${Math.min(...mbpsValues).toFixed(2)}–${Math.max(...mbpsValues).toFixed(2)}  ` +
        `first-byte ${Math.round(Math.min(...firstByteValues))}–${Math.round(Math.max(...firstByteValues))}ms`,
    );
  }
}

if (JSON_OUT) {
  mkdirSync(dirname(JSON_OUT), { recursive: true });
  writeFileSync(JSON_OUT, `${JSON.stringify({ capturedAt: new Date().toISOString(), results }, null, 2)}\n`);
  console.log(`\nwrote ${JSON_OUT}`);
}
