import assert from 'node:assert/strict';

// 不变量 5：续传 / 重传不会把「已确认字节」重复计数。
//
// 两个层面都建模：
//   (A) 接收侧：把每条 ACK 看成一个半开区间 [start,end)，已确认集合是这些区间的并集，并先夹到
//       [0,fileSize]。并集天然幂等、可交换——重传/乱序/重复 ACK 不会让计数变大；因此
//       「已确认字节 ≤ 文件长度」「进度 ≤ 100%」「进度单调不减」都是并集的性质。续传时用
//       resolveCheckpointOffset 取回已落盘偏移 O，再叠加重传的 [O,fileSize)，并集恰好等于整个文件。
//   (B) 发送侧：用真实的 ReceiveCreditGate 跑一段发送循环（发送/ACK/重复 ACK/回退 ACK/更新窗口），
//       断言 persisted 单调不减、persisted ≤ sent ≤ total、进度 ≤ 1。

import { resolveCheckpointOffset, type ResumeCheckpoint } from '../services/receive/resumeCheckpoint.ts';
import { ReceiveCreditGate } from '../services/send/receiveCredit.ts';
import { type Gen, array, forAll, int, record } from './runner.ts';

type Interval = { s: number; e: number };

const normalize = (list: Interval[]): Interval[] => {
  const valid = list.filter((iv) => iv.e > iv.s).sort((a, b) => a.s - b.s || a.e - b.e);
  const out: Interval[] = [];
  for (const iv of valid) {
    const last = out[out.length - 1];
    if (last && iv.s <= last.e) {
      last.e = Math.max(last.e, iv.e);
    } else {
      out.push({ s: iv.s, e: iv.e });
    }
  }
  return out;
};

const lengthOf = (list: Interval[]): number => list.reduce((n, iv) => n + (iv.e - iv.s), 0);
const union = (a: Interval[], b: Interval[]): Interval[] => normalize([...a, ...b]);

type Ack = { start: number; len: number };

const clampAck = (ack: Ack, fileSize: number): Interval => {
  const s = Math.max(0, Math.min(fileSize, ack.start));
  const e = Math.max(0, Math.min(fileSize, ack.start + ack.len));
  return { s, e };
};

const ackGen: Gen<Ack> = record({ start: int(-50, 550), len: int(-20, 200) });
const ackModelGen: Gen<{ fileSize: number; acks: Ack[] }> = record({
  fileSize: int(0, 500),
  acks: array(ackGen, 0, 20),
});

forAll(
  'confirmed bytes: ACK unions are idempotent and commutative and never exceed the file length',
  ackModelGen,
  ({ fileSize, acks }) => {
    let confirmed: Interval[] = [];
    let prevLen = 0;
    for (const ack of acks) {
      const next = union(confirmed, [clampAck(ack, fileSize)]);
      const len = lengthOf(next);
      assert.ok(len <= fileSize, `confirmed ${len} must not exceed fileSize ${fileSize}`);
      assert.ok(len >= prevLen, 'confirmed bytes are monotone non-decreasing');
      if (fileSize > 0) {
        const progress = len / fileSize;
        assert.ok(progress >= 0 && progress <= 1, `progress ${progress} must stay in [0,1]`);
      }
      confirmed = next;
      prevLen = len;
    }

    // 顺序无关：正序 / 逆序 / 排序 应用同一组 ACK，结果一致。
    const forward = acks.reduce<Interval[]>((acc, ack) => union(acc, [clampAck(ack, fileSize)]), []);
    const backward = [...acks]
      .reverse()
      .reduce<Interval[]>((acc, ack) => union(acc, [clampAck(ack, fileSize)]), []);
    const sorted = [...acks]
      .sort((a, b) => clampAck(a, fileSize).s - clampAck(b, fileSize).s)
      .reduce<Interval[]>((acc, ack) => union(acc, [clampAck(ack, fileSize)]), []);
    const doubled = [...acks, ...acks].reduce<Interval[]>(
      (acc, ack) => union(acc, [clampAck(ack, fileSize)]),
      [],
    );
    assert.equal(lengthOf(backward), lengthOf(forward), 'order of ACKs must not change the count');
    assert.equal(lengthOf(sorted), lengthOf(forward), 'sorting ACKs must not change the count');
    assert.equal(lengthOf(doubled), lengthOf(forward), 'duplicate ACKs must not double-count');
  },
);

forAll(
  'confirmed bytes: resuming from a clamped checkpoint and re-receiving the remainder sums to exactly the file length',
  record({ fileSize: int(1, 500), rawCommitted: int(-100, 700) }),
  ({ fileSize, rawCommitted }) => {
    const checkpoint: ResumeCheckpoint = {
      sessionId: 's',
      metadataFingerprint: 'm',
      fileIndex: 0,
      committedBytes: rawCommitted,
      totalSize: fileSize,
      updatedAt: 0,
    };
    // 偏移被夹到 [0,fileSize]（负数 -> 0，超过文件长度 -> fileSize）。
    const offset = resolveCheckpointOffset(checkpoint, 0, fileSize);
    assert.ok(offset >= 0 && offset <= fileSize, 'resume offset is clamped into the file');

    // 已确认（检查点）+ 重传的剩余后缀 —— 并集必须正好等于整份文件，不重复计数。
    const confirmed: Interval[] = [{ s: 0, e: offset }, { s: offset, e: fileSize }];
    assert.equal(lengthOf(normalize(confirmed)), fileSize, 'resume + suffix covers the file exactly once');
  },
);

// ---------------------------------------------------------------------------
// 发送侧：真实 ReceiveCreditGate 的发送循环。
// ---------------------------------------------------------------------------
type CreditAction = { kind: number; amount: number };

forAll(
  'confirmed bytes: the sender credit gate keeps persisted monotone and progress under 100%',
  record({
    total: int(0, 400),
    window: int(1, 64),
    actions: array(record({ kind: int(0, 3), amount: int(0, 80) }), 0, 24),
  }) as Gen<{ total: number; window: number; actions: CreditAction[] }>,
  ({ total, window, actions }) => {
    const gate = new ReceiveCreditGate(total, 0, window);
    let lastPersisted = 0;
    for (const action of actions) {
      const snap = gate.snapshot();
      if (action.kind === 0) {
        // 发送：只在信用窗口内发，字节数夹到可用额度。
        const available = Math.max(
          0,
          Math.min(total - snap.sentOverallBytes, snap.persistedOverallBytes + snap.receiveWindowBytes - snap.sentOverallBytes),
        );
        const send = Math.min(available, action.amount);
        if (send > 0) gate.recordSent(send);
      } else if (action.kind === 1) {
        // 前进 ACK：persisted 提升，但不超过已发送字节。
        const target = Math.min(snap.sentOverallBytes, snap.persistedOverallBytes + action.amount);
        gate.update(target, snap.receiveWindowBytes, total);
      } else if (action.kind === 2) {
        // 重复/回退 ACK：接收端口径回退时 gate 必须保留更高值。
        const target = Math.max(0, snap.persistedOverallBytes - action.amount);
        gate.update(target, snap.receiveWindowBytes, total);
      } else {
        // 更新窗口（合法范围内）。
        gate.update(snap.persistedOverallBytes, 1 + (action.amount % 64), total);
      }

      const now = gate.snapshot();
      assert.ok(now.persistedOverallBytes <= now.sentOverallBytes, 'persisted must not exceed sent');
      assert.ok(now.sentOverallBytes <= total, 'sent must not exceed total');
      assert.ok(
        now.persistedOverallBytes >= lastPersisted,
        'persisted bytes never regress (credit is monotone)',
      );
      if (total > 0) {
        const progress = now.sentOverallBytes / total;
        assert.ok(progress >= 0 && progress <= 1, `sender progress ${progress} must stay in [0,1]`);
      }
      lastPersisted = now.persistedOverallBytes;
    }
  },
);
