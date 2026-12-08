import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

// 新增不变量：并发不超发。
//
// 「不超发」在单线程事件循环下有两条独立路径，都建模：
//   (A) 同步临界区：真实 SignalingSessionLimiter（Map 计数）与真实 DO 名额账本
//       applySessionSlotReserve（单条 SQL 原子读改写）——任意 acquire/reserve/release 交错，
//       活跃数恒 ≤ 配额。这里用事件顺序模型驱动真实实现，覆盖「同一时刻多个请求竞争」的排序。
//   (B) 异步交错：显式用一个可控的微任务泵（logical clock + 唤醒队列）让多个异步 worker 真正
//       在 await 之间互相穿插，确认只要临界区里没有 await，活跃数就不会越过配额；反向用一段
//       「读-await-写」的非原子门做负向控制，证明上面的断言确实能抓到超额。

import {
  applySessionSlotRelease,
  applySessionSlotReserve,
  initializeSessionSlotSchema,
} from '../services/signaling/sessionStore.ts';
import { createSignalingSessionLimiter } from '../services/signalingRateLimitPolicy.ts';
import { createFixedWindowRateLimiter } from '../services/fixedWindowRateLimit.ts';
import { createSqlite } from '../scripts/test-stubs/sqlite-adapter.ts';
import { type Gen, array, forAll, int, record } from './runner.ts';

// ---------------------------------------------------------------------------
// (A1) 真实 SignalingSessionLimiter：事件顺序模型。
// ---------------------------------------------------------------------------
type SeatEvent = { t: number; kind: 'acquire' | 'release'; conn: number };

forAll(
  'concurrency: signaling seat limiter never lets more than the quota be active under any interleaving',
  record({
    cap: int(1, 6),
    arrivals: array(int(0, 10), 0, 10),
    holds: array(int(0, 6), 0, 10),
    releaseFirst: int(0, 1),
  }) as Gen<{ cap: number; arrivals: number[]; holds: number[]; releaseFirst: number }>,
  ({ cap, arrivals, holds, releaseFirst }) => {
    const connections = Math.min(arrivals.length, holds.length);
    const limiter = createSignalingSessionLimiter(cap);
    const events: SeatEvent[] = [];
    for (let i = 0; i < connections; i += 1) {
      events.push({ t: arrivals[i], kind: 'acquire', conn: i });
      if (holds[i] > 0) events.push({ t: arrivals[i] + holds[i], kind: 'release', conn: i });
    }
    // releaseFirst=1 时同一时刻先放行释放再处理获取（更宽松，仍不该超额）。
    events.sort((a, b) => {
      if (a.t !== b.t) return a.t - b.t;
      const aRank = a.kind === 'release' ? 0 : 1;
      const bRank = b.kind === 'release' ? 0 : 1;
      const rank = releaseFirst ? aRank - bRank : bRank - aRank;
      return rank !== 0 ? rank : a.conn - b.conn;
    });

    const acquired = new Set<number>();
    for (const ev of events) {
      if (ev.kind === 'acquire') {
        if (limiter.tryAcquire('ip')) acquired.add(ev.conn);
      } else if (acquired.has(ev.conn)) {
        limiter.release('ip');
        acquired.delete(ev.conn);
      }
      const active = limiter.getActiveSessionCount();
      assert.ok(active <= cap, `active seats ${active} must not exceed cap ${cap}`);
    }
    assert.equal(limiter.getActiveSessionCount(), acquired.size, 'tracked active equals held connections');
    assert.ok(limiter.getActiveSessionCount() <= cap);
  },
);

// ---------------------------------------------------------------------------
// (A2) 固定窗口限流：同一窗口内并发消费只会放行配额条。
// ---------------------------------------------------------------------------
forAll(
  'concurrency: a fixed-window rate limiter admits at most the quota from a same-instant burst',
  record({ maxAttempts: int(1, 6), attempts: int(0, 12) }),
  ({ maxAttempts, attempts }) => {
    const limiter = createFixedWindowRateLimiter({ maxAttempts, maxTrackedKeys: 1, windowMs: 10_000 });
    let allowed = 0;
    // 所有请求落在同一逻辑时刻（同一窗口），相互竞争同一配额。
    for (let i = 0; i < attempts; i += 1) {
      if (limiter.consume('ip', 1_000).allowed) allowed += 1;
    }
    assert.equal(allowed, Math.min(maxAttempts, attempts), 'exactly the quota is admitted from a burst');
    assert.ok(allowed <= maxAttempts);
  },
);

// ---------------------------------------------------------------------------
// (A3) 真实 DO 名额账本：任意 reserve/release 交错，活跃名额 ≤ 上限。
// ---------------------------------------------------------------------------
forAll(
  'concurrency: the Durable Object slot ledger never holds more live slots than the cap',
  record({ cap: int(1, 5), conns: int(0, 9), releaseAt: array(int(0, 12), 0, 9) }) as Gen<{
    cap: number;
    conns: number;
    releaseAt: number[];
  }>,
  ({ cap, conns, releaseAt }) => {
    const db = new DatabaseSync(':memory:');
    try {
      const sql = createSqlite(db);
      initializeSessionSlotSchema(sql);
      const ttl = 1_000_000;
      type Ev = { t: number; kind: 'reserve' | 'release'; i: number };
      const events: Ev[] = [];
      for (let i = 0; i < conns; i += 1) {
        events.push({ t: i, kind: 'reserve', i });
        const rel = releaseAt[i] ?? 0;
        if (rel > i) events.push({ t: rel, kind: 'release', i });
      }
      // 同一时刻先释放再获取（更宽松），并保持稳定顺序。
      events.sort((a, b) => a.t - b.t || (a.kind === 'release' ? -1 : 1) - (b.kind === 'release' ? -1 : 1) || a.i - b.i);

      const live = new Set<number>();
      for (const ev of events) {
        if (ev.kind === 'reserve') {
          const ok = applySessionSlotReserve(sql, {
            slotId: `s${ev.i}`,
            clientKey: 'ip',
            releaseToken: `t${ev.i}`,
            now: 1_000,
            maxSessions: cap,
            ttlMs: ttl,
          });
          if (ok) live.add(ev.i);
        } else if (live.has(ev.i)) {
          applySessionSlotRelease(sql, `s${ev.i}`, `t${ev.i}`);
          live.delete(ev.i);
        }
        assert.ok(live.size <= cap, `live slots ${live.size} must not exceed cap ${cap}`);

        // 用真实账本回读，确认内存跟踪与库内计数一致。
        const rows = sql
          .exec<{ count: number }>('SELECT COUNT(*) AS count FROM signaling_session_slots WHERE client_key = ?', 'ip')
          .toArray();
        assert.equal(Number(rows[0]?.count ?? 0), live.size, 'ledger row count matches live reservations');
        assert.ok(Number(rows[0]?.count ?? 0) <= cap);
      }
    } finally {
      db.close();
    }
  },
);

// ---------------------------------------------------------------------------
// (B) 异步交错：可控微任务泵，验证「临界区无 await 就不超发」，并做负向控制。
// ---------------------------------------------------------------------------
type Pump = { sleep: (ms: number) => Promise<void>; run: () => Promise<void> };

const createPump = (): Pump => {
  let clock = 0;
  let seq = 0;
  const wakeups: { at: number; order: number; resolve: () => void }[] = [];
  return {
    sleep(ms: number): Promise<void> {
      return new Promise<void>((resolve) => {
        wakeups.push({ at: clock + Math.max(0, ms), order: ++seq, resolve });
      });
    },
    async run(): Promise<void> {
      let guard = 0;
      while (wakeups.length > 0) {
        wakeups.sort((a, b) => a.at - b.at || a.order - b.order);
        const next = wakeups.shift()!;
        clock = next.at;
        next.resolve();
        // 让已就绪的 await 分支尽量推进，模拟事件循环里的多次微任务轮转。
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        if (++guard > 1_000_000) throw new Error('pump runaway');
      }
    },
  };
};

type AcquirePattern = 'atomic' | 'stale-read';

const runWorkers = async (pattern: AcquirePattern, cap: number, workerDelays: readonly (readonly number[])[]): Promise<number> => {
  const pump = createPump();
  let active = 0;
  let maxActive = 0;
  const work = async (delays: readonly number[]) => {
    for (const delay of delays) {
      await pump.sleep(delay);
      if (pattern === 'atomic') {
        // 临界区（读-判-写）之间没有 await：单线程下天然原子。
        if (active < cap) {
          active += 1;
          maxActive = Math.max(maxActive, active);
        }
      } else {
        // 反例：先读到陈旧值，再 await，再写回——两个 worker 都看到 cap-1 就会一起写。
        const seen = active;
        await pump.sleep(0);
        if (seen < cap) {
          active += 1;
          maxActive = Math.max(maxActive, active);
        }
      }
      await pump.sleep(1);
      active -= 1;
    }
  };
  // 先启动所有 worker（各自跑到第一个 sleep 处挂起），再驱动泵，最后等它们收尾。
  // 顺序不能反：先 await Promise.all 会把泵饿死，worker 永远停在第一次 sleep 上。
  const running = workerDelays.map((delays) => work(delays));
  await pump.run();
  await Promise.all(running);
  return maxActive;
};

test('concurrency: async interleaving never exceeds the cap (and a stale-read gate is detected)', async () => {
  // 正例：原子门在 8 个 worker / cap 3 / 多轮交错下永不超额。
  const cap = 3;
  const workerDelays = Array.from({ length: 8 }, (_, w) =>
    Array.from({ length: 4 }, (_, k) => (w * 7 + k * 3) % 5),
  );
  const maxActive = await runWorkers('atomic', cap, workerDelays);
  assert.ok(maxActive <= cap, `atomic gate must never exceed cap: observed ${maxActive} > ${cap}`);

  // 负向控制：同样的调度器喂给 stale-read 门，worker 数超过配额时必然观测到超额——
  // 证明上面的断言不是空转。（需要 workers > cap 才能把陈旧读累积到 cap 之上。）
  const badCap = 2;
  const badMaxActive = await runWorkers('stale-read', badCap, [
    [0, 0],
    [0, 0],
    [0, 0],
    [0, 0],
  ]);
  assert.ok(badMaxActive > badCap, `stale-read gate should over-issue (observed max ${badMaxActive}, cap ${badCap})`);
});
