import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useRoomVoice } from './useRoomVoice.ts';
import type { RoomVoiceApi } from './useRoomVoice.ts';

type AttachTarget = Parameters<RoomVoiceApi['attachConnection']>[0];

function surface() {
  const api = useRoomVoice();
  return createElement('div', null, JSON.stringify({
    joined: api.joined,
    muted: api.muted,
    volume: api.volume,
    micVolume: api.micVolume,
    remoteMemberCount: api.remoteMemberCount,
    error: api.error,
    hasJoin: typeof api.joinVoice === 'function',
    hasToggle: typeof api.toggleMute === 'function',
    hasAttach: typeof api.attachConnection === 'function',
    hasSetMicVolume: typeof api.setMicVolume === 'function',
  }));
}

test('useRoomVoice SSR 初始态：未加入、未静音、默认音量 100、micVolume 100、命令齐全', () => {
  const html = renderToStaticMarkup(createElement(surface));
  assert.match(html, /&quot;joined&quot;:false/);
  assert.match(html, /&quot;muted&quot;:false/);
  assert.match(html, /&quot;volume&quot;:100/);
  assert.match(html, /&quot;micVolume&quot;:100/);
  assert.match(html, /&quot;hasJoin&quot;:true/);
  assert.match(html, /&quot;hasAttach&quot;:true/);
  assert.match(html, /&quot;hasSetMicVolume&quot;:true/);
});

/** 用 SSR 渲染触发 hook，拿到 api 供测试直接调用（副作用会在测试进程里真实发生）。 */
function mountVoice(): RoomVoiceApi {
  let api: RoomVoiceApi | undefined;
  const Probe = () => {
    api = useRoomVoice();
    return null;
  };
  renderToStaticMarkup(createElement(Probe));
  if (!api) throw new Error('未能捕获 useRoomVoice 的返回值');
  return api;
}

function makeFakeConnection() {
  const attached: (MediaStreamTrack | null)[] = [];
  const connection = {
    open: false,
    remoteAudioStream: { getAudioTracks: () => [] as MediaStreamTrack[] },
    on: () => {},
    off: () => {},
    async attachAudioTrack(track: MediaStreamTrack | null) {
      attached.push(track);
    },
    async setAudioBitrate() {},
  };
  return { connection: connection as unknown as AttachTarget, attached };
}

const g = globalThis as unknown as {
  AudioContext?: typeof AudioContext;
  navigator?: unknown;
};

function installMicrophone(stream: MediaStream) {
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: async () => stream } },
    configurable: true,
    writable: true,
  });
  return () => {
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  };
}

function makeMicStream() {
  const track = { kind: 'audio', enabled: true, stop: () => {} } as unknown as MediaStreamTrack;
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
  return { track, stream };
}

test('joinVoice 经 WebAudio 增益链对外发送 destination track，setMicVolume 夹取并改增益', async () => {
  const { track: micTrack, stream } = makeMicStream();
  const outTrack = { kind: 'audio' } as unknown as MediaStreamTrack;
  let gainNode: { gain: { value: number } } | null = null;
  let closed = false;
  let contextCreated = 0;

  class FakeGain {
    gain = { value: 1 };
    connect() {}
    disconnect() {}
  }
  class FakeSource {
    connect() {}
    disconnect() {}
  }
  class FakeDestination {
    stream = { getAudioTracks: () => [outTrack] };
    connect() {}
    disconnect() {}
  }
  class FakeAudioContext {
    state = 'running';
    constructor() {
      contextCreated += 1;
    }
    createMediaStreamSource() {
      return new FakeSource();
    }
    createGain() {
      gainNode = new FakeGain();
      return gainNode;
    }
    createMediaStreamDestination() {
      return new FakeDestination();
    }
    close() {
      this.state = 'closed';
      closed = true;
      return Promise.resolve();
    }
  }

  const restoreNavigator = installMicrophone(stream);
  const savedAudio = g.AudioContext;
  g.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
  try {
    const api = mountVoice();
    const { connection, attached } = makeFakeConnection();
    api.attachConnection(connection);
    await api.joinVoice();

    assert.equal(contextCreated, 1, '应在 joinVoice 后创建 AudioContext');
    assert.ok(gainNode, '应创建 GainNode');
    assert.equal((gainNode as { gain: { value: number } }).gain.value, 1, '默认 100% 增益应为 1');
    // 对外发送的是 destination 的 track，而不是原始麦克风轨。
    assert.equal(attached[attached.length - 1], outTrack);
    assert.notEqual(attached[attached.length - 1], micTrack);

    // 夹取：500→200（增益 2），-50→0（增益 0），150→1.5，NaN→默认 100（增益 1）。
    api.setMicVolume(500);
    assert.equal((gainNode as { gain: { value: number } }).gain.value, 2);
    api.setMicVolume(-50);
    assert.equal((gainNode as { gain: { value: number } }).gain.value, 0);
    api.setMicVolume(150);
    assert.equal((gainNode as { gain: { value: number } }).gain.value, 1.5);
    api.setMicVolume(Number.NaN);
    assert.equal((gainNode as { gain: { value: number } }).gain.value, 1);

    // 静音只切原始麦克轨 enabled，且 replaceTrack(null)；gain 不受影响。
    await api.toggleMute();
    assert.equal((micTrack as { enabled: boolean }).enabled, false);
    assert.equal(attached[attached.length - 1], null);

    api.leaveVoice();
    assert.equal(closed, true, 'leaveVoice 应关闭 AudioContext');
  } finally {
    if (savedAudio) g.AudioContext = savedAudio;
    else delete g.AudioContext;
    restoreNavigator();
  }
});

test('WebAudio 不可用时回退为原始麦克风轨并 console.warn，不阻塞通话', async () => {
  const { track: micTrack, stream } = makeMicStream();
  const restoreNavigator = installMicrophone(stream);
  const savedAudio = g.AudioContext;
  delete g.AudioContext;
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    const api = mountVoice();
    const { connection, attached } = makeFakeConnection();
    api.attachConnection(connection);
    await api.joinVoice();

    // 回退：直接发原始麦克风轨，并告警一次。
    assert.equal(attached[attached.length - 1], micTrack);
    assert.equal(warnings.length, 1);
    // 回退后 setMicVolume 仍可调用（没有增益节点，不抛错）。
    assert.doesNotThrow(() => api.setMicVolume(150));
  } finally {
    console.warn = originalWarn;
    if (savedAudio) g.AudioContext = savedAudio;
    restoreNavigator();
  }
});
