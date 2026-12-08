import assert from 'node:assert/strict';
import { test } from 'node:test';

// 不变量 2：房间销毁后不再产生信令广播。
//
// 生产侧没有一个单独可注入的「房间广播状态机」——广播只散落在 worker 的会话生命周期
// 与 shareRoomExpiry 的一次性看门狗里（见 docs/invariants.md 与 property-bug-map.md）。
// 所以这里按任务允许的「优先纯测试内建模」：用一个带可注入时钟/定时器的参考模型把不变量
// 写成可执行规格。模型有两处刻意贴近真实实现：
//   1. 过期看门狗的排期直接调用生产函数 planShareRoomExpiryCheck（一次性定时器对齐到
//      expiresAt，不轮询）；
//   2. 「销毁」必须同时做三件事——置终态、清 peer、取消所有挂起的定时器——少做一件，
//      后面任意长的 tick 都会把幽灵广播放出来。
//
// 属性只在「已经销毁」的分支上做终态断言：未销毁的房间有心跳在挂着，推进任意长的时间
// 本来就应该继续广播，那不是违反不变量。

import { planShareRoomExpiryCheck } from '../services/screenShare/shareRoomExpiry.ts';
import { type Gen, array, forAll, int, record } from './runner.ts';

/** 可注入的假时钟 + 定时器队列：只在 advance 时按到期顺序触发，不依赖真实 setTimeout。 */
const createScheduler = () => {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    schedule(delayMs: number, fn: () => void): number {
      const id = ++seq;
      timers.set(id, { at: now + Math.max(0, delayMs), fn });
      return id;
    },
    cancel(id: number): void {
      timers.delete(id);
    },
    advance(ms: number): void {
      const target = now + Math.max(0, ms);
      let guard = 0;
      for (;;) {
        let nextId = -1;
        let nextAt = Number.POSITIVE_INFINITY;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (timer.at < nextAt || (timer.at === nextAt && id < nextId))) {
            nextAt = timer.at;
            nextId = id;
          }
        }
        if (nextId === -1) break;
        now = Math.max(now, nextAt);
        const timer = timers.get(nextId)!;
        timers.delete(nextId);
        timer.fn();
        if (++guard > 1_000_000) throw new Error('scheduler advance runaway');
      }
      now = target;
    },
    pendingCount: () => timers.size,
  };
};

type Scheduler = ReturnType<typeof createScheduler>;

type RoomOptions = {
  /** leaky=true 模拟「销毁忘了取消定时器 / 忘了拦广播」的回归版本，用于验证属性非空。 */
  leaky?: boolean;
};

/**
 * 房间参考模型：peer 集合 + 广播计数 + 挂起定时器。
 * `notify` 是唯一的广播出口；销毁后它必须是纯 no-op。
 */
const createRoom = (scheduler: Scheduler, options: RoomOptions = {}) => {
  const leaky = options.leaky ?? false;
  const peers = new Set<number>();
  let destroyed = false;
  let broadcastEvents = 0;
  let deliveries = 0;
  const timers: number[] = [];

  const api = {
    get destroyed() {
      return destroyed;
    },
    get broadcastEvents() {
      return broadcastEvents;
    },
    get deliveries() {
      return deliveries;
    },
    notify(): void {
      if (destroyed && !leaky) return;
      broadcastEvents += 1;
      deliveries += peers.size;
    },
    join(peer: number): void {
      if (destroyed && !leaky) return;
      peers.add(peer);
      api.notify();
    },
    leave(peer: number): void {
      if (destroyed && !leaky) return;
      if (peers.delete(peer)) api.notify();
    },
    startHeartbeat(intervalMs: number): void {
      if (destroyed && !leaky) return;
      const interval = Math.max(1, intervalMs);
      const beat = () => {
        api.notify();
        timers.push(scheduler.schedule(interval, beat));
      };
      timers.push(scheduler.schedule(interval, beat));
    },
    scheduleExpiry(expiresAt: number): void {
      if (destroyed && !leaky) return;
      const plan = planShareRoomExpiryCheck({ expiresAt }, scheduler.now());
      if (!plan) return;
      timers.push(
        scheduler.schedule(plan.delayMs, () => {
          api.notify();
          api.destroy();
        }),
      );
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      peers.clear();
      if (!leaky) {
        for (const id of timers) scheduler.cancel(id);
        timers.length = 0;
      }
    },
  };
  return api;
};

type RawStep = { k: number; a: number; b: number };

const applyStep = (room: ReturnType<typeof createRoom>, scheduler: Scheduler, step: RawStep): void => {
  switch (step.k) {
    case 0:
      room.join(step.a % 4);
      break;
    case 1:
      room.leave(step.a % 4);
      break;
    case 2:
      room.notify();
      break;
    case 3:
      scheduler.advance(1 + (step.b % 20));
      break;
    case 4:
      room.startHeartbeat(1 + (step.b % 20));
      break;
    case 5:
      room.scheduleExpiry(scheduler.now() + step.a);
      break;
    default:
      room.destroy();
      break;
  }
};

/**
 * 跑一段事件序列，并断言「销毁后静止」不变量。返回终态供控制组比较。
 * 该函数就是属性与负向控制共用的检查器：leaky 房间必须让它抛错。
 */
const verifyDestroyedIsQuiet = (
  steps: readonly RawStep[],
  options: RoomOptions,
): { destroyed: boolean; broadcastEvents: number; deliveries: number } => {
  const scheduler = createScheduler();
  const room = createRoom(scheduler, options);
  for (const step of steps) applyStep(room, scheduler, step);

  if (!room.destroyed) {
    // 未销毁：心跳仍在，推进时间应继续广播——不违反不变量，直接返回。
    return { destroyed: false, broadcastEvents: room.broadcastEvents, deliveries: room.deliveries };
  }

  const afterDestroy = { events: room.broadcastEvents, deliveries: room.deliveries };

  // 任意长的 tick 都不能再放出一条广播。
  scheduler.advance(500_000);
  assert.equal(
    room.broadcastEvents,
    afterDestroy.events,
    'a destroyed room must not broadcast no matter how long the clock runs',
  );
  assert.equal(
    room.deliveries,
    afterDestroy.deliveries,
    'a destroyed room must not deliver to peers after destroy',
  );
  assert.equal(scheduler.pendingCount(), 0, 'destroy must cancel every pending timer');

  // 销毁后即便有代码继续调 join/notify，也必须被终态拦住。
  const beforeCalls = room.broadcastEvents;
  room.notify();
  room.join(99);
  room.leave(0);
  assert.equal(room.broadcastEvents, beforeCalls, 'mutating a destroyed room must be a no-op');

  return { destroyed: true, broadcastEvents: room.broadcastEvents, deliveries: room.deliveries };
};

const stepGen: Gen<RawStep> = record({
  k: int(0, 6),
  a: int(0, 30),
  b: int(0, 30),
});

forAll(
  'room lifecycle: a destroyed room never broadcasts again on any interleaving',
  array(stepGen, 0, 16),
  (steps) => {
    verifyDestroyedIsQuiet(steps, {});
  },
);

// 负向控制：同样的检查器必须能抓到「销毁不清定时器 / 不拦广播」的回归版本。
// 否则上面那条属性可能因为用例从不真正销毁而空转。
test('room lifecycle: the checker detects a room that keeps broadcasting after destroy', () => {
  const leakySteps: RawStep[] = [
    { k: 4, a: 0, b: 4 }, // startHeartbeat，interval 5
    { k: 6, a: 0, b: 0 }, // destroy（leaky 版本不取消定时器）
    { k: 3, a: 0, b: 200 }, // 推进 201ms，心跳继续触发
  ];
  assert.throws(
    () => verifyDestroyedIsQuiet(leakySteps, { leaky: true }),
    /destroyed room must not broadcast/,
    'the checker must detect a room that keeps broadcasting after destroy',
  );
});
