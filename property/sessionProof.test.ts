import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

// 不变量 3：会话 proof 轮换是线性、不可回滚的。
//
// 真实路径在 services/signaling/sessionStore.ts 的「读改写」三段里：
//   planSessionAdmission（只读，算出 expectedProofHash）→ commitSessionBindingRotation（重读快照，
//   只有当前 proofHash 仍等于 expectedProofHash 才允许写入，否则 superseded 且不落库）。
// AGENTS.md 明确要求「proof 轮换落库前必须重读绑定（读改写竞态）」。这里用真实 sqlite + 真实
// 函数把三种情形写成属性：
//   A 并发注册交错：都在同一时刻读到同一份（空）绑定、expectedProofHash=null，然后按任意顺序
//     提交——只允许第一个真正写入，其余全部 superseded，绝不会把新 proof 覆盖成旧值。
//   B 顺序轮换：每次 plan 读到当前 proof，提交后存储的 proof 单调前进；旧 proof 只在宽限期内
//     仍被接受，宽限期一到即失效。
//   C 静态摘要（secretHash）窗口只开一次：后续成功轮换不得续期它的过期时间，边界时刻严格失效。

import {
  commitSessionBindingRotation,
  findSessionBinding,
  initializeSessionBindingSchema,
  planSessionAdmission,
} from '../services/signaling/sessionStore.ts';
import {
  type SessionProofHistoryEntry,
  shouldAcceptSessionAdmission,
} from '../services/signaling/sessionBinding.ts';
import {
  SESSION_PROOF_GRACE_MS,
  SESSION_PROOF_HISTORY_LIMIT,
  SESSION_SECRET_HASH_GRACE_MS,
  SIGNALING_SESSION_BINDING_MS,
} from '../constants/signaling.ts';
import { createSqlite } from '../scripts/test-stubs/sqlite-adapter.ts';
import { type Gen, array, forAll, int, record } from './runner.ts';

/** shouldAcceptSessionAdmission 入参的子集：把快照字段显式定型，避免对象字面量推断成 any。 */
type AdmissionBase = {
  boundSecretHash: string | null;
  storedProofHash: string;
  recentProofHashes: SessionProofHistoryEntry[];
  secretHashGraceExpiresAt: number;
  incomingProofHash?: string;
  incomingSecretHash?: string;
};

const GRACE_MS = SESSION_SECRET_HASH_GRACE_MS;
const PROOF_GRACE_MS = SESSION_PROOF_GRACE_MS;
const TTL_MS = SIGNALING_SESSION_BINDING_MS;

/** 把一个整数标签编码成合法的 64 位小写十六进制串；不同标签必不同。 */
const hex64 = (tag: number): string => tag.toString(16).padStart(64, '0');

type Db = ReturnType<typeof createSqlite> & { close: () => void };

const freshDb = (): Db => {
  const db = new DatabaseSync(':memory:');
  const sql = createSqlite(db);
  initializeSessionBindingSchema(sql);
  return Object.assign(sql, { close: () => db.close() });
};

// ---------------------------------------------------------------------------
// A. 并发注册交错：只有一个提交能赢，且赢的是「提交顺序里的第一个」。
// ---------------------------------------------------------------------------
const concurrentGen: Gen<{ k: number; perm: number[] }> = record({
  k: int(2, 6),
  perm: array(int(0, 1000), 0, 8),
});

forAll(
  'session proof: concurrent registrations cannot roll a proof back — exactly the first committer wins',
  concurrentGen,
  ({ k, perm }) => {
    const sql = freshDb();
    try {
      const peerId = 'peer-concurrent';
      const now = 1_000_000;
      const secretHash = hex64(0xabc);
      const proofs = Array.from({ length: k }, (_, i) => hex64(i + 1));

      // 所有注册都在任何提交之前读取同一份（空）绑定（都带登记时必有的静态摘要）。
      const plans = proofs.map(() =>
        planSessionAdmission(sql, {
          peerId,
          incomingSecretHash: secretHash,
          incomingProofHash: undefined,
          now,
        }),
      );
      for (const plan of plans) {
        assert.equal(plan.allowed, true);
        assert.equal(plan.allowed && plan.needsRotation, true);
        assert.equal(plan.allowed && plan.needsRotation ? plan.expectedProofHash : 'x', null);
      }

      // 生成一个提交顺序（由 perm 决定，缺失位置视为 0，稳定排序）。
      const idx = Array.from({ length: k }, (_, i) => i);
      idx.sort((x, y) => (perm[x] ?? 0) - (perm[y] ?? 0) || x - y);

      const results: { tag: number; superseded: boolean }[] = [];
      for (const i of idx) {
        const plan = plans[i];
        assert.equal(plan.allowed && plan.needsRotation, true);
        const res = commitSessionBindingRotation(sql, {
          peerId,
          now,
          proofHash: proofs[i],
          boundSecretHash: plan.allowed && plan.needsRotation ? plan.boundSecretHash : undefined,
          expectedProofHash: plan.allowed && plan.needsRotation ? plan.expectedProofHash : undefined,
          graceMs: GRACE_MS,
          proofGraceMs: PROOF_GRACE_MS,
          ttlMs: TTL_MS,
        });
        results.push({ tag: i, superseded: res.superseded });
      }

      const winners = results.filter((r) => !r.superseded);
      assert.equal(winners.length, 1, 'exactly one concurrent registration may commit');
      assert.equal(results.findIndex((r) => !r.superseded), 0, 'only the first committer may win');
      assert.equal(winners[0].tag, idx[0], 'the winner is the first in commit order');

      const stored = findSessionBinding(sql, peerId, now);
      assert.ok(stored);
      assert.equal(stored.proofHash, proofs[idx[0]], 'stored proof is the winner, never a stale one');
    } finally {
      sql.close();
    }
  },
);

// ---------------------------------------------------------------------------
// B. 顺序轮换：proof 单调前进，旧 proof 精确在宽限期边界失效。
// ---------------------------------------------------------------------------
const rotationGen: Gen<{ count: number }> = record({ count: int(1, 4) });

forAll(
  'session proof: sequential rotations advance monotonically and retire the previous proof after the grace window',
  rotationGen,
  ({ count }) => {
    const sql = freshDb();
    try {
      const peerId = 'peer-rotate';
      const secretHash = hex64(0x51);
      const spacing = 1_000;
      let now = 1_000_000;
      let currentProof: string | null = null;

      // 第 0 步做首次登记（带静态摘要），之后 count 步做轮换。
      for (let step = 0; step <= count; step += 1) {
        const nextProof = hex64(step + 1);
        const plan = planSessionAdmission(sql, {
          peerId,
          incomingSecretHash: step === 0 ? secretHash : undefined,
          incomingProofHash: step === 0 ? undefined : (currentProof as string),
          now,
        });
        assert.equal(plan.allowed && plan.needsRotation, true);

        const res = commitSessionBindingRotation(sql, {
          peerId,
          now,
          proofHash: nextProof,
          boundSecretHash: plan.allowed && plan.needsRotation ? plan.boundSecretHash : undefined,
          expectedProofHash: plan.allowed && plan.needsRotation ? plan.expectedProofHash : undefined,
          graceMs: GRACE_MS,
          proofGraceMs: PROOF_GRACE_MS,
          ttlMs: TTL_MS,
        });
        assert.equal(res.superseded, false, 'a sequential rotation must never be superseded');

        const stored = findSessionBinding(sql, peerId, now);
        assert.ok(stored);
        assert.equal(stored.proofHash, nextProof, 'stored proof advances monotonically');
        assert.ok(
          stored.recentProofHashes.length <= SESSION_PROOF_HISTORY_LIMIT,
          'proof history is bounded',
        );

        if (currentProof !== null) {
          const base: AdmissionBase = {
            boundSecretHash: stored.secretHash,
            storedProofHash: stored.proofHash,
            recentProofHashes: stored.recentProofHashes,
            secretHashGraceExpiresAt: stored.secretHashExpiresAt,
            incomingProofHash: currentProof,
          };
          assert.equal(
            shouldAcceptSessionAdmission({ ...base, now: now + PROOF_GRACE_MS - 1 }),
            'allow',
            'the just-retired proof is still accepted inside its grace window',
          );
          assert.equal(
            shouldAcceptSessionAdmission({ ...base, now: now + PROOF_GRACE_MS }),
            'reject',
            'the retired proof is rejected exactly when its grace window closes',
          );
        }

        currentProof = nextProof;
        now += spacing;
      }
    } finally {
      sql.close();
    }
  },
);

// ---------------------------------------------------------------------------
// C. 静态摘要窗口只开一次：成功轮换不得续期，边界严格失效。
// ---------------------------------------------------------------------------
const secretGen: Gen<{ rotateDelay: number }> = record({
  rotateDelay: int(0, GRACE_MS - 1), // 在静态摘要窗口内轮换
});

forAll(
  'session proof: the static secret window opens once and a later rotation never extends it',
  secretGen,
  ({ rotateDelay }) => {
    const sql = freshDb();
    try {
      const peerId = 'peer-secret';
      const secretHash = hex64(0x77);
      const t0 = 2_000_000;
      const secretExpiresAt = t0 + GRACE_MS;

      // 首次登记：开静态摘要窗口。
      const p0 = planSessionAdmission(sql, {
        peerId,
        incomingSecretHash: secretHash,
        incomingProofHash: undefined,
        now: t0,
      });
      assert.equal(p0.allowed && p0.needsRotation, true);
      commitSessionBindingRotation(sql, {
        peerId,
        now: t0,
        proofHash: hex64(1),
        boundSecretHash: p0.allowed && p0.needsRotation ? p0.boundSecretHash : undefined,
        expectedProofHash: p0.allowed && p0.needsRotation ? p0.expectedProofHash : undefined,
        graceMs: GRACE_MS,
        proofGraceMs: PROOF_GRACE_MS,
        ttlMs: TTL_MS,
      });

      const first = findSessionBinding(sql, peerId, t0);
      assert.ok(first);
      assert.equal(first.secretHashExpiresAt, secretExpiresAt, 'first bind opens the secret window');

      // 窗口内做一次成功轮换——不得续期。
      const rotateAt = t0 + rotateDelay;
      const p1 = planSessionAdmission(sql, {
        peerId,
        incomingProofHash: hex64(1),
        now: rotateAt,
      });
      assert.equal(p1.allowed && p1.needsRotation, true);
      commitSessionBindingRotation(sql, {
        peerId,
        now: rotateAt,
        proofHash: hex64(2),
        boundSecretHash: p1.allowed && p1.needsRotation ? p1.boundSecretHash : undefined,
        expectedProofHash: p1.allowed && p1.needsRotation ? p1.expectedProofHash : undefined,
        graceMs: GRACE_MS,
        proofGraceMs: PROOF_GRACE_MS,
        ttlMs: TTL_MS,
      });

      const rotated = findSessionBinding(sql, peerId, rotateAt);
      assert.ok(rotated);
      assert.equal(
        rotated.secretHashExpiresAt,
        secretExpiresAt,
        'a rotation must not extend the static secret window',
      );

      // 边界：窗口最后一毫秒仍接受静态摘要，到期那一刻起拒绝。
      const base: AdmissionBase = {
        boundSecretHash: rotated.secretHash,
        storedProofHash: rotated.proofHash,
        recentProofHashes: rotated.recentProofHashes,
        secretHashGraceExpiresAt: rotated.secretHashExpiresAt,
        incomingSecretHash: secretHash,
      };
      assert.equal(
        shouldAcceptSessionAdmission({ ...base, now: secretExpiresAt - 1 }),
        'allow',
        'the static secret hash is accepted through the last millisecond of its window',
      );
      assert.equal(
        shouldAcceptSessionAdmission({ ...base, now: secretExpiresAt }),
        'reject',
        'the static secret hash is rejected the moment its window closes',
      );
    } finally {
      sql.close();
    }
  },
);
