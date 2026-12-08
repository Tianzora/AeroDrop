import assert from 'node:assert/strict';

import { decideViewerHeartbeat } from '../services/screenShare/viewerHeartbeatPolicy.ts';
import { constant, forAll, int, oneOf, record } from './runner.ts';

const HEARTBEAT_TIMEOUT_MS = 30_000;
const HARD_TIMEOUT_MS = 300_000;
const OPTIONS = { heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS, hardTimeoutMs: HARD_TIMEOUT_MS };
const BASE = 1_000_000;

forAll(
  'heartbeat: decision follows gap, tab visibility, and transport state',
  record({
    gap: int(0, HARD_TIMEOUT_MS + 1),
    tabHidden: oneOf(constant(true), constant(false)),
    state: oneOf(constant('connecting'), constant('disconnected'), constant('failed'), constant('closed')),
    dataChannelOpen: oneOf(constant(true), constant(false)),
  }),
  ({ gap, tabHidden, state, dataChannelOpen }) => {
    const decision = decideViewerHeartbeat(
      { lastHeartbeatAt: BASE, now: BASE + gap, connectionState: state, dataChannelOpen, tabHidden },
      OPTIONS,
    );
    const expected =
      state === 'failed' || state === 'closed'
        ? 'transport-failed'
        : gap >= HARD_TIMEOUT_MS
          ? 'hard-timeout'
          : gap >= HEARTBEAT_TIMEOUT_MS && !tabHidden
            ? 'heartbeat-timeout'
            : null;
    if (expected === null) {
      assert.equal(decision.action, 'keep');
    } else {
      assert.equal(decision.action, 'close');
      if (decision.action === 'close') assert.equal(decision.reason, expected);
    }
  },
);

forAll(
  'heartbeat: fresh beat is never killed',
  record({ gap: int(0, HEARTBEAT_TIMEOUT_MS - 1), tabHidden: oneOf(constant(true), constant(false)) }),
  ({ gap, tabHidden }) => {
    const decision = decideViewerHeartbeat(
      {
        lastHeartbeatAt: BASE,
        now: BASE + gap,
        connectionState: 'disconnected',
        dataChannelOpen: false,
        tabHidden,
      },
      OPTIONS,
    );
    assert.equal(decision.action, 'keep');
  },
);

forAll(
  'heartbeat: healthy transport always refreshes, never closes',
  int(0, 1_000_000),
  (gap) => {
    const decision = decideViewerHeartbeat(
      {
        lastHeartbeatAt: BASE,
        now: BASE + gap,
        connectionState: 'connected',
        dataChannelOpen: true,
        tabHidden: true,
      },
      OPTIONS,
    );
    assert.equal(decision.action, 'keep');
    if (decision.action === 'keep') assert.equal(decision.refresh, true);
  },
);

forAll(
  'heartbeat: offline decision is monotonic as the gap grows',
  record({ first: int(0, HARD_TIMEOUT_MS), second: int(0, HARD_TIMEOUT_MS) }),
  ({ first, second }) => {
    const low = Math.min(first, second);
    const high = Math.max(first, second);
    const decide = (gap: number) =>
      decideViewerHeartbeat(
        {
          lastHeartbeatAt: BASE,
          now: BASE + gap,
          connectionState: 'disconnected',
          dataChannelOpen: false,
          tabHidden: false,
        },
        OPTIONS,
      );
    if (decide(low).action === 'close') assert.equal(decide(high).action, 'close');
  },
);

forAll(
  'heartbeat: hidden tab is exempt at 30s but not at 5min',
  int(HEARTBEAT_TIMEOUT_MS, HARD_TIMEOUT_MS - 1),
  (gap) => {
    const hidden = decideViewerHeartbeat(
      { lastHeartbeatAt: BASE, now: BASE + gap, connectionState: 'disconnected', dataChannelOpen: false, tabHidden: true },
      OPTIONS,
    );
    const visible = decideViewerHeartbeat(
      { lastHeartbeatAt: BASE, now: BASE + gap, connectionState: 'disconnected', dataChannelOpen: false, tabHidden: false },
      OPTIONS,
    );
    assert.equal(hidden.action, 'keep');
    assert.equal(visible.action, 'close');
  },
);
