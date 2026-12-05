import { useCallback, useEffect, useRef, useState } from 'react';
import type { DataConnection } from '../peerRuntime';
import { VOICE_CONFIG } from '../../constants/voice';
import { clampVolume, describeMicrophoneError, volumeToGain } from './voiceCore';

interface AttachedVoiceConnection {
  connection: DataConnection;
  onAudioStream: (stream: MediaStream) => void;
  onOpen: () => void;
}

export interface RoomVoiceApi {
  /** 是否已加入语音（已获取本地麦克风）。 */
  joined: boolean;
  /** 当前是否静音（静音只 replaceTrack(null)，不重协商）。 */
  muted: boolean;
  /** 对端播放音量，0–200 百分比。 */
  volume: number;
  /** 我的麦克风输入增益，0–200 百分比（与 volume 同量纲，经 WebAudio 增益链）。 */
  micVolume: number;
  /** 正在收听的远端成员数量。 */
  remoteMemberCount: number;
  error: string | null;
  joinVoice: () => Promise<void>;
  leaveVoice: () => void;
  toggleMute: () => Promise<void>;
  setVolume: (value: number) => void;
  setMicVolume: (value: number) => void;
  /** 把一条 room DataConnection 接入语音；聊天/共享开关不影响它。 */
  attachConnection: (connection: DataConnection) => void;
  /** 房间结束时清理麦克风与所有远端播放器。 */
  reset: () => void;
}

/**
 * 房间语音：复用 M1 的 room DataConnection（PC 建好即预留 audio transceiver）。
 * 加入/开麦/静音只 addTrack/replaceTrack，不触发重协商；共享开停不会碰这里。
 */
export function useRoomVoice(): RoomVoiceApi {
  const [joined, setJoined] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolumeState] = useState<number>(VOICE_CONFIG.DEFAULT_VOLUME);
  const [micVolume, setMicVolumeState] = useState<number>(VOICE_CONFIG.DEFAULT_VOLUME);
  const [remoteMemberCount, setRemoteMemberCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const connectionsRef = useRef<Map<DataConnection, AttachedVoiceConnection>>(new Map());
  const localStreamRef = useRef<MediaStream | null>(null);
  const audioElementsRef = useRef<Map<DataConnection, HTMLAudioElement>>(new Map());
  const joinedRef = useRef(false);
  const mutedRef = useRef(false);
  const volumeRef = useRef<number>(VOICE_CONFIG.DEFAULT_VOLUME);
  const micVolumeRef = useRef<number>(VOICE_CONFIG.DEFAULT_VOLUME);
  // WebAudio 输入增益链：原始麦克风流 → 增益 → destination，对外发的是 destination 的 track。
  const audioContextRef = useRef<AudioContext | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micGainRef = useRef<GainNode | null>(null);
  const micDestinationRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const processedTrackRef = useRef<MediaStreamTrack | null>(null);

  /** 拆除 WebAudio 增益链，复位对外发送轨道。幂等。 */
  const teardownMicGain = useCallback(() => {
    try {
      micSourceRef.current?.disconnect();
    } catch {
      // 节点可能已随 context 一起关闭。
    }
    try {
      micGainRef.current?.disconnect();
    } catch {
      // 同上。
    }
    try {
      micDestinationRef.current?.disconnect();
    } catch {
      // 同上。
    }
    const context = audioContextRef.current;
    if (context && context.state !== 'closed') {
      void context.close().catch(() => undefined);
    }
    audioContextRef.current = null;
    micSourceRef.current = null;
    micGainRef.current = null;
    micDestinationRef.current = null;
    processedTrackRef.current = null;
  }, []);

  /** 为本地麦克流建立增益链；失败时告警并回退为原始轨道，不阻塞通话。 */
  const setupMicGain = useCallback(
    (stream: MediaStream) => {
      try {
        const globalAudio = globalThis as unknown as {
          AudioContext?: typeof AudioContext;
          webkitAudioContext?: typeof AudioContext;
        };
        const AudioContextCtor = globalAudio.AudioContext ?? globalAudio.webkitAudioContext;
        if (typeof AudioContextCtor !== 'function') throw new Error('当前浏览器不支持 WebAudio');
        const context = new AudioContextCtor();
        const source = context.createMediaStreamSource(stream);
        const gain = context.createGain();
        gain.gain.value = volumeToGain(micVolumeRef.current);
        const destination = context.createMediaStreamDestination();
        source.connect(gain);
        gain.connect(destination);
        audioContextRef.current = context;
        micSourceRef.current = source;
        micGainRef.current = gain;
        micDestinationRef.current = destination;
        processedTrackRef.current = destination.stream.getAudioTracks()[0] ?? null;
      } catch (audioError) {
        console.warn('WebAudio 麦克风增益链初始化失败，回退为原始麦克风轨道', audioError);
        teardownMicGain();
      }
    },
    [teardownMicGain]
  );

  /** 对外发送用的本地轨道：优先增益链输出，不可用时退回原始麦克风轨。 */
  const outboundTrack = useCallback((): MediaStreamTrack | null => {
    if (!joinedRef.current) return null;
    return processedTrackRef.current ?? localStreamRef.current?.getAudioTracks()[0] ?? null;
  }, []);

  const syncRemoteCount = useCallback(() => {
    let count = 0;
    connectionsRef.current.forEach(({ connection }) => {
      if (connection.remoteAudioStream.getAudioTracks().length > 0) count += 1;
    });
    setRemoteMemberCount(count);
  }, []);

  const applyLocalTrack = useCallback(async (connection: DataConnection) => {
    const track = outboundTrack();
    try {
      await connection.attachAudioTrack(mutedRef.current ? null : track);
      await connection.setAudioBitrate(VOICE_CONFIG.BITRATE_BPS);
    } catch {
      // 通道刚建立时 replaceTrack 可能短暂失败；下次加入/开会话会再同步。
    }
  }, [outboundTrack]);

  const attachConnection = useCallback(
    (connection: DataConnection) => {
      if (connectionsRef.current.has(connection)) {
        void applyLocalTrack(connection);
        return;
      }
      const onAudioStream = (stream: MediaStream) => {
        if (typeof document === 'undefined') return;
        let element = audioElementsRef.current.get(connection);
        if (!element) {
          element = document.createElement('audio');
          element.autoplay = true;
          element.setAttribute('playsinline', 'true');
          element.style.display = 'none';
          document.body.appendChild(element);
          audioElementsRef.current.set(connection, element);
        }
        if (element.srcObject !== stream) element.srcObject = stream;
        element.volume = volumeToGain(volumeRef.current);
        void element.play().catch(() => {
          // 浏览器可能要求一次用户手势后才能播放；用户点「加入语音」后重试。
        });
        syncRemoteCount();
      };
      const onOpen = () => {
        // room PC 的 answer 完成前 replaceTrack 可能被丢弃；通道 open 后再盖一次章。
        void applyLocalTrack(connection);
      };
      connection.on('audio-stream', onAudioStream);
      connection.on('open', onOpen);
      connectionsRef.current.set(connection, { connection, onAudioStream, onOpen });
      if (connection.remoteAudioStream.getAudioTracks().length > 0) {
        onAudioStream(connection.remoteAudioStream);
      }
      void applyLocalTrack(connection);
      if (connection.open) onOpen();
    },
    [applyLocalTrack, syncRemoteCount]
  );

  const joinVoice = useCallback(async () => {
    if (joinedRef.current) return;
    if (connectionsRef.current.size === 0) {
      setError('房间连接尚未建立，请稍后再加入语音');
      return;
    }
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia(VOICE_CONFIG.MIC_CONSTRAINTS);
      localStreamRef.current = stream;
      // 先建增益链，applyLocalTrack 会对外发送 destination 的 track（失败则回退原始轨）。
      setupMicGain(stream);
      joinedRef.current = true;
      mutedRef.current = false;
      setJoined(true);
      setMuted(false);
      await Promise.all(
        Array.from(connectionsRef.current.values()).map(({ connection }) => applyLocalTrack(connection))
      );
    } catch (micError) {
      setError(describeMicrophoneError(micError));
    }
  }, [applyLocalTrack, setupMicGain]);

  const leaveVoice = useCallback(() => {
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    teardownMicGain();
    joinedRef.current = false;
    mutedRef.current = false;
    setJoined(false);
    setMuted(false);
    audioElementsRef.current.forEach((element) => {
      element.srcObject = null;
      element.remove();
    });
    audioElementsRef.current.clear();
    setRemoteMemberCount(0);
    connectionsRef.current.forEach(({ connection }) => {
      void connection.attachAudioTrack(null).catch(() => undefined);
    });
  }, [teardownMicGain]);

  const toggleMute = useCallback(async () => {
    if (!joinedRef.current) return;
    const nextMuted = !mutedRef.current;
    mutedRef.current = nextMuted;
    setMuted(nextMuted);
    // 静音只切原始麦克轨的 enabled（增益链仍独立工作），并 replaceTrack(null) 停发。
    const sourceTrack = localStreamRef.current?.getAudioTracks()[0] ?? null;
    if (sourceTrack) sourceTrack.enabled = !nextMuted;
    const track = outboundTrack();
    await Promise.all(
      Array.from(connectionsRef.current.values()).map(({ connection }) =>
        connection.attachAudioTrack(nextMuted ? null : track).catch(() => undefined)
      )
    );
  }, [outboundTrack]);

  const setVolume = useCallback((value: number) => {
    const next = clampVolume(value);
    volumeRef.current = next;
    setVolumeState(next);
    audioElementsRef.current.forEach((element) => {
      element.volume = volumeToGain(next);
    });
  }, []);

  const setMicVolume = useCallback((value: number) => {
    const next = clampVolume(value);
    micVolumeRef.current = next;
    setMicVolumeState(next);
    const gain = micGainRef.current;
    if (gain) {
      try {
        gain.gain.value = volumeToGain(next);
      } catch {
        // 增益节点可能已随 context 关闭；下次加入语音会重建。
      }
    }
  }, []);

  const reset = useCallback(() => {
    leaveVoice();
    connectionsRef.current.forEach(({ connection, onAudioStream, onOpen }) => {
      connection.off('audio-stream', onAudioStream);
      connection.off('open', onOpen);
    });
    connectionsRef.current.clear();
    setError(null);
  }, [leaveVoice]);

  useEffect(() => {
    return () => {
      localStreamRef.current?.getTracks().forEach((track) => track.stop());
      teardownMicGain();
      audioElementsRef.current.forEach((element) => {
        element.srcObject = null;
        element.remove();
      });
      audioElementsRef.current.clear();
      connectionsRef.current.forEach(({ connection, onAudioStream, onOpen }) => {
        connection.off('audio-stream', onAudioStream);
        connection.off('open', onOpen);
      });
      connectionsRef.current.clear();
    };
  }, [teardownMicGain]);

  return {
    joined,
    muted,
    volume,
    micVolume,
    remoteMemberCount,
    error,
    joinVoice,
    leaveVoice,
    toggleMute,
    setVolume,
    setMicVolume,
    attachConnection,
    reset,
  };
}
