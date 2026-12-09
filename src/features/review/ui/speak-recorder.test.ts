// Unit tests for browser audio capture, single-use microphone pre-warming, complete teardown,
// audio session routing, and local prechecks in Speak review: synchronous AudioContext activation
// before getUserMedia, Web Audio node disconnect and async MediaRecorder/track teardown on stop
// and cancel, serialized teardown before re-capture, slide-out cancel regression with tarnished
// streams, 10-second timeout, minimum duration enforcement, silence classification when running,
// avoiding false silence while suspended, and zero track leaks across races and test controllers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activateSpeakMicrophoneSession,
  hasWarmSpeakMicrophone,
  isSpeakMicrophoneSessionActive,
  MAX_RECORD_MS,
  MIC_ACCESS_ERROR,
  releaseSpeakMicrophone,
  startSpeakRecording,
  STOP_TIMEOUT_MS,
  suspendSpeakMicrophoneForPlayback,
  TIMEOUT_ERROR,
  TOO_SHORT_ERROR,
  warmSpeakMicrophone,
  type SpeakRecorderWindow,
} from './speak-recorder.ts';

type RecorderListener = (event: { data?: Blob }) => void;

type FakeTrack = {
  readyState: MediaStreamTrackState;
  enabled: boolean;
  muted: boolean;
  stop: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  emitEnded: () => void;
};

type FakeStreamEntry = {
  stream: MediaStream;
  track: FakeTrack;
};

type FakeRecorderHandle = {
  stream: MediaStream;
  emitStop: (chunkSize?: number) => void;
  emitError: (nextState?: RecordingState) => void;
};

function createFakeStream(): FakeStreamEntry {
  const endedListeners = new Set<() => void>();
  const track: FakeTrack = {
    readyState: 'live',
    enabled: true,
    muted: false,
    stop: vi.fn(() => {
      track.readyState = 'ended';
    }),
    addEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === 'ended') {
        endedListeners.add(listener);
      }
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === 'ended') {
        endedListeners.delete(listener);
      }
    }),
    emitEnded() {
      track.readyState = 'ended';
      for (const listener of [...endedListeners]) {
        listener();
      }
    },
  };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

type EnvironmentOptions = {
  asyncStop?: boolean;
  audioContextState?: AudioContextState;
  audioSessionType?: string;
  emptyChunks?: boolean;
  getSampleValue?: (stream: MediaStream | null) => number;
  getUserMedia?: () => Promise<MediaStream>;
  onAudioContextClose?: (stream: MediaStream | null) => void;
  onAudioContextResume?: (context: { setState: (state: AudioContextState) => void }) => void;
  onRecorderStop?: (stream: MediaStream) => void;
  sampleValue?: number;
  throwOnGetFloatTimeDomainData?: boolean;
  throwOnRecorderStart?: boolean | ((attempt: number) => boolean);
};

function installBrowserEnvironment(options: EnvironmentOptions = {}) {
  const events: string[] = [];
  const audioSessionTypeAtConstruct: string[] = [];
  const audioSessionTypeAtCapture: string[] = [];
  const audioSession = { type: options.audioSessionType ?? 'auto' };
  const firstEntry = createFakeStream();
  const createdStreams: FakeStreamEntry[] = [firstEntry];
  const recorders: FakeRecorderHandle[] = [];
  let defaultStreamIndex = 0;

  let currentAudioContextState: AudioContextState = options.audioContextState ?? 'running';
  const getFloatTimeDomainData = vi.fn();
  const construct = vi.fn();
  const sourceDisconnect = vi.fn();
  const analyserDisconnect = vi.fn();
  const setAudioContextState = (state: AudioContextState) => {
    currentAudioContextState = state;
  };
  const resume = vi.fn(() => {
    events.push('audioContext.resume');
    options.onAudioContextResume?.({ setState: setAudioContextState });
    return Promise.resolve();
  });
  const close = vi.fn(() => Promise.resolve());
  const recorderConstruct = vi.fn();
  let recorderStartAttempts = 0;

  class FakeAudioContext {
    private attachedStream: MediaStream | null = null;

    get state(): AudioContextState {
      return currentAudioContextState;
    }

    resume = resume;
    close = () => {
      currentAudioContextState = 'closed';
      options.onAudioContextClose?.(this.attachedStream);
      events.push('audioContext.close');
      return close();
    };
    createMediaStreamSource = vi.fn((stream: MediaStream) => {
      this.attachedStream = stream;
      return {
        connect: vi.fn(),
        disconnect: sourceDisconnect,
      };
    });
    createAnalyser = vi.fn(() => ({
      fftSize: 2048,
      disconnect: analyserDisconnect,
      getFloatTimeDomainData: (buffer: Float32Array) => {
        getFloatTimeDomainData(buffer);
        if (options.throwOnGetFloatTimeDomainData) {
          throw new Error('analyser failed');
        }
        const value = options.getSampleValue
          ? options.getSampleValue(this.attachedStream)
          : (options.sampleValue ?? 0);
        buffer.fill(value);
      },
    }));

    constructor() {
      currentAudioContextState = options.audioContextState ?? 'running';
      construct();
      audioSessionTypeAtConstruct.push(audioSession.type);
      events.push('audioContext.construct');
    }
  }

  class FakeMediaRecorder {
    static isTypeSupported = vi.fn((mime: string) => mime === 'audio/webm;codecs=opus');
    state: RecordingState = 'inactive';
    mimeType: string;
    private stream: MediaStream;
    private listeners = new Map<string, Set<RecorderListener>>();

    constructor(stream: MediaStream, init?: MediaRecorderOptions) {
      this.stream = stream;
      recorderConstruct(stream);
      this.mimeType = init?.mimeType ?? 'audio/webm';
      recorders.push({
        stream,
        emitStop: (chunkSize = options.emptyChunks ? 0 : 4) => {
          this.finishStop(chunkSize);
        },
        emitError: (nextState: RecordingState = 'inactive') => {
          this.state = nextState;
          events.push('recorder.error');
          for (const listener of [...(this.listeners.get('error') ?? [])]) {
            listener({});
          }
        },
      });
    }

    addEventListener(type: string, listener: RecorderListener) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(listener);
    }

    removeEventListener(type: string, listener: RecorderListener) {
      this.listeners.get(type)?.delete(listener);
    }

    start() {
      recorderStartAttempts += 1;
      const shouldThrow =
        typeof options.throwOnRecorderStart === 'function'
          ? options.throwOnRecorderStart(recorderStartAttempts)
          : Boolean(options.throwOnRecorderStart);
      if (shouldThrow) {
        throw new Error('recorder failed');
      }
      this.state = 'recording';
    }

    private finishStop(chunkSize: number) {
      if (this.state === 'inactive') {
        return;
      }
      this.state = 'inactive';
      options.onRecorderStop?.(this.stream);
      events.push('recorder.stop');
      const data = chunkSize > 0 ? new Uint8Array(chunkSize).fill(1) : new Uint8Array(0);
      const chunk = new Blob([data], { type: this.mimeType });
      for (const listener of [...(this.listeners.get('dataavailable') ?? [])]) {
        listener({ data: chunk });
      }
      for (const listener of [...(this.listeners.get('stop') ?? [])]) {
        listener({});
      }
    }

    stop() {
      if (options.asyncStop) {
        events.push('recorder.stopRequested');
        return;
      }
      this.finishStop(options.emptyChunks ? 0 : 4);
    }
  }

  const getUserMedia = vi.fn(() => {
    events.push('getUserMedia');
    audioSessionTypeAtCapture.push(audioSession.type);
    if (options.getUserMedia) {
      return options.getUserMedia();
    }
    if (defaultStreamIndex === 0) {
      defaultStreamIndex += 1;
      return Promise.resolve(firstEntry.stream);
    }
    const next = createFakeStream();
    createdStreams.push(next);
    defaultStreamIndex += 1;
    return Promise.resolve(next.stream);
  });

  vi.stubGlobal('navigator', { audioSession, mediaDevices: { getUserMedia } });
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);

  return {
    events,
    audioSession,
    audioSessionTypeAtConstruct,
    audioSessionTypeAtCapture,
    track: firstEntry.track,
    stream: firstEntry.stream,
    createdStreams,
    recorders,
    getUserMedia,
    recorderConstruct,
    audioContext: {
      construct,
      resume,
      close,
      sourceDisconnect,
      analyserDisconnect,
      setState: setAudioContextState,
    },
    getFloatTimeDomainData,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  delete (globalThis as SpeakRecorderWindow).__vextoSpeakRecorder;
  releaseSpeakMicrophone();
});

afterEach(() => {
  delete (globalThis as SpeakRecorderWindow).__vextoSpeakRecorder;
  releaseSpeakMicrophone();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('startSpeakRecording (browser capture and outcome classification)', () => {
  it('constructs AudioContext and calls resume synchronously before getUserMedia resolves', async () => {
    let resolveStream!: (stream: MediaStream) => void;
    const env = installBrowserEnvironment({
      getUserMedia: () =>
        new Promise<MediaStream>((resolve) => {
          resolveStream = resolve;
        }),
    });

    const startPromise = startSpeakRecording(vi.fn());

    expect(env.events).toEqual(['audioContext.construct', 'audioContext.resume', 'getUserMedia']);
    expect(env.audioContext.resume).toHaveBeenCalledOnce();

    resolveStream(env.stream);
    const active = await startPromise;
    active.cancel();
  });

  it('closes the pre-created AudioContext, restores playback, and rejects with MIC_ACCESS_ERROR when getUserMedia rejects', async () => {
    const env = installBrowserEnvironment({
      audioSessionType: 'playback',
      getUserMedia: () => Promise.reject(new Error('Permission denied')),
    });

    await expect(startSpeakRecording(vi.fn())).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('closes the pre-created AudioContext, stops tracks, and restores playback when MediaRecorder fails to start', async () => {
    const env = installBrowserEnvironment({
      audioSessionType: 'playback',
      throwOnRecorderStart: true,
    });

    await expect(startSpeakRecording(vi.fn())).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('returns too-short when duration is below MIN_RECORD_MS even if silent, and cleans up resources', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0,
    });

    const active = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(150);
    const outcome = await active.stop();

    expect(outcome).toEqual({ ok: false, reason: 'too-short', message: TOO_SHORT_ERROR });
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.sourceDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.analyserDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('returns too-short when an audible recording produces an empty blob', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      sampleValue: 0.25,
      emptyChunks: true,
    });

    const active = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(600);
    const outcome = await active.stop();

    expect(outcome).toEqual({ ok: false, reason: 'too-short', message: TOO_SHORT_ERROR });
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('classifies silent audio as kind silent when AudioContext is running', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0,
    });

    const active = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(600);
    const outcome = await active.stop();

    expect(outcome).toEqual({ ok: true, kind: 'silent' });
    expect(env.getFloatTimeDomainData).toHaveBeenCalled();
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.sourceDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.analyserDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('returns kind clip without objectUrl when AudioContext is running with audible speech', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });

    const active = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(800);
    const outcome = await active.stop();

    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.kind !== 'clip') {
      throw new Error('Expected clip outcome');
    }
    expect(outcome.clip.blob).toBeInstanceOf(Blob);
    expect(outcome.clip.blob.size).toBe(4);
    expect(outcome.clip.mimeType).toBe('audio/webm;codecs=opus');
    expect(outcome.clip.durationSeconds).toBe(0.8);
    expect('objectUrl' in outcome.clip).toBe(false);
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.sourceDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.analyserDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('returns kind clip without falsely marking silent when AudioContext stays suspended', async () => {
    const env = installBrowserEnvironment({ audioContextState: 'suspended', sampleValue: 0 });

    const active = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(800);
    const outcome = await active.stop();

    expect(env.getFloatTimeDomainData).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.kind !== 'clip') {
      throw new Error('Expected clip outcome');
    }
    expect(outcome.clip.blob.size).toBe(4);
    expect(outcome.clip.durationSeconds).toBe(0.8);
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('auto-stops at MAX_RECORD_MS with timeout outcome, stops tracks, and restores playback', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });
    const onAutoStop = vi.fn();

    await startSpeakRecording(onAutoStop);
    await vi.advanceTimersByTimeAsync(MAX_RECORD_MS);

    expect(onAutoStop).toHaveBeenCalledOnce();
    expect(onAutoStop).toHaveBeenCalledWith({
      ok: false,
      reason: 'timeout',
      message: TIMEOUT_ERROR,
    });
    expect(env.audioContext.sourceDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.analyserDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('does not invoke onAutoStop when cancel is called before timeout completes', async () => {
    const env = installBrowserEnvironment({
      asyncStop: true,
      audioContextState: 'running',
      sampleValue: 0.25,
    });
    const onAutoStop = vi.fn();

    const active = await startSpeakRecording(onAutoStop);
    vi.advanceTimersByTime(MAX_RECORD_MS);
    // Cancel while the timeout's async MediaRecorder stop is still pending.
    active.cancel();
    env.recorders[0].emitStop();
    await Promise.resolve();
    await Promise.resolve();

    expect(onAutoStop).not.toHaveBeenCalled();
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('samples and closes the audio meter synchronously inside stop before awaiting async MediaRecorder stop', async () => {
    let liveSample = 0.25;
    const env = installBrowserEnvironment({
      asyncStop: true,
      audioContextState: 'running',
      audioSessionType: 'playback',
      getSampleValue: () => liveSample,
    });

    const active = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(40); // Before the first 50ms meter interval tick.
    vi.setSystemTime(Date.now() + 400);

    // Caller calls stop() inside pointerup and immediately unlocks playback / mutes audio.
    const stopPromise = active.stop();
    expect(env.getFloatTimeDomainData).toHaveBeenCalledOnce();
    expect(env.audioContext.sourceDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.analyserDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();

    liveSample = 0;
    env.audioSession.type = 'playback';

    env.recorders[0].emitStop();
    const outcome = await stopPromise;

    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.kind !== 'clip') {
      throw new Error('Expected audible clip sampled synchronously before stop resolved');
    }
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('disconnects nodes, closes AudioContext, stops tracks, and restores playback on cancel', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });

    const active = await startSpeakRecording(vi.fn());
    active.cancel();

    expect(env.audioContext.sourceDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.analyserDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('stops tracks and closes AudioContext without opening MediaRecorder when a standalone start is aborted', async () => {
    let resolveStream!: (stream: MediaStream) => void;
    const env = installBrowserEnvironment({
      audioSessionType: 'playback',
      getUserMedia: () =>
        new Promise<MediaStream>((resolve) => {
          resolveStream = resolve;
        }),
    });

    const controller = new AbortController();
    const startPromise = startSpeakRecording(vi.fn(), controller.signal);
    controller.abort();

    resolveStream(env.stream);
    await expect(startPromise).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.recorderConstruct).not.toHaveBeenCalled();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
    expect(hasWarmSpeakMicrophone()).toBe(false);
  });

  it('returns MIC_ACCESS_ERROR when MediaRecorder dispatches error mid-recording or during stop, never silent or too-short', async () => {
    // 1. Mid-recording error while silent and shorter than MIN_RECORD_MS.
    const envMid = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0,
    });

    const activeMid = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(100);
    envMid.recorders[0].emitError('inactive');
    const midOutcome = await activeMid.stop();

    expect(midOutcome).toEqual({ ok: false, reason: 'mic', message: MIC_ACCESS_ERROR });
    expect(envMid.track.stop).toHaveBeenCalledOnce();
    expect(envMid.audioContext.close).toHaveBeenCalledOnce();
    expect(envMid.audioSession.type).toBe('playback');

    // 2. Mid-recording error after MIN_RECORD_MS while AudioContext sampled silence.
    const envMidLong = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0,
    });

    const activeMidLong = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(600);
    envMidLong.recorders[0].emitError('recording');
    const midLongOutcome = await activeMidLong.stop();

    expect(midLongOutcome).toEqual({ ok: false, reason: 'mic', message: MIC_ACCESS_ERROR });
    expect(envMidLong.track.stop).toHaveBeenCalledOnce();
    expect(envMidLong.audioSession.type).toBe('playback');

    // 3. Error dispatched asynchronously during stop() while AudioContext sampled silence.
    const envDuringStop = installBrowserEnvironment({
      asyncStop: true,
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0,
    });

    const activeDuringStop = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(600);
    const stopPromise = activeDuringStop.stop();
    envDuringStop.recorders[0].emitError('inactive');
    const duringStopOutcome = await stopPromise;

    expect(duringStopOutcome).toEqual({ ok: false, reason: 'mic', message: MIC_ACCESS_ERROR });
    expect(envDuringStop.track.stop).toHaveBeenCalledOnce();
    expect(envDuringStop.audioSession.type).toBe('playback');
  });

  it('bounds a hung normal stop() by STOP_TIMEOUT_MS, returns MIC_ACCESS_ERROR, stops tracks, and restores playback', async () => {
    const env = installBrowserEnvironment({
      asyncStop: true,
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });

    const first = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(600);
    const stopPromise = first.stop();
    expect(env.createdStreams[0].track.stop).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(STOP_TIMEOUT_MS);
    const outcome = await stopPromise;

    expect(outcome).toEqual({ ok: false, reason: 'mic', message: MIC_ACCESS_ERROR });
    expect(env.createdStreams[0].track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');

    // Subsequent recording starts cleanly and restores playback (activeRecorderCount did not leak).
    const second = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    second.cancel();
    env.recorders[1].emitStop();
    expect(env.createdStreams[1].track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('immediately releases tracks, settles hung stop(), and restores playback on releaseSpeakMicrophone, suspendSpeakMicrophoneForPlayback, or cancel()', async () => {
    // 1. releaseSpeakMicrophone() during a hung stop().
    const envRelease = installBrowserEnvironment({
      asyncStop: true,
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });

    const rec1 = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(600);
    const stop1 = rec1.stop();
    expect(envRelease.track.stop).not.toHaveBeenCalled();

    releaseSpeakMicrophone();
    expect(envRelease.track.stop).toHaveBeenCalledOnce();
    expect(envRelease.audioSession.type).toBe('playback');
    expect(await stop1).toEqual({ ok: false, reason: 'mic', message: MIC_ACCESS_ERROR });

    // 2. suspendSpeakMicrophoneForPlayback() during a hung stop().
    const envSuspend = installBrowserEnvironment({
      asyncStop: true,
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });

    activateSpeakMicrophoneSession();
    const rec2 = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(600);
    const stop2 = rec2.stop();
    expect(envSuspend.track.stop).not.toHaveBeenCalled();

    suspendSpeakMicrophoneForPlayback();
    expect(envSuspend.track.stop).toHaveBeenCalledOnce();
    expect(envSuspend.audioSession.type).toBe('playback');
    expect(isSpeakMicrophoneSessionActive()).toBe(true);
    expect(await stop2).toEqual({ ok: false, reason: 'mic', message: MIC_ACCESS_ERROR });

    // 3. active.cancel() during a hung stop().
    const envCancel = installBrowserEnvironment({
      asyncStop: true,
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });

    const rec3 = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(600);
    const stop3 = rec3.stop();
    expect(envCancel.track.stop).not.toHaveBeenCalled();

    rec3.cancel();
    expect(envCancel.track.stop).toHaveBeenCalledOnce();
    expect(envCancel.audioSession.type).toBe('playback');
    expect(await stop3).toEqual({ ok: false, reason: 'mic', message: MIC_ACCESS_ERROR });
  });

  it('guards synchronous analyser.getFloatTimeDomainData exceptions inside stop(), cleans up tracks, and avoids false silence', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0,
      throwOnGetFloatTimeDomainData: true,
    });

    const active = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(600);
    const outcome = await active.stop();

    expect(env.getFloatTimeDomainData).toHaveBeenCalled();
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.kind !== 'clip') {
      throw new Error(`Expected non-silent clip outcome, got ${JSON.stringify(outcome)}`);
    }
    expect(outcome.clip.blob.size).toBe(4);
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });
});

describe('slide-out cancel isolation and async teardown serialization', () => {
  it('acquires a fresh stream after slide-out cancel so a browser that silences reused streams never falsely reports silence', async () => {
    const tarnishedStreams = new Set<MediaStream>();
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      onAudioContextClose: (stream) => {
        if (stream) {
          tarnishedStreams.add(stream);
        }
      },
      onRecorderStop: (stream) => {
        tarnishedStreams.add(stream);
      },
      getSampleValue: (stream) => (stream && tarnishedStreams.has(stream) ? 0 : 0.25),
    });

    await warmSpeakMicrophone();
    expect(env.getUserMedia).toHaveBeenCalledTimes(1);
    expect(hasWarmSpeakMicrophone()).toBe(true);

    // First hold consumes the pre-warmed stream, then user slides out to cancel.
    const first = await startSpeakRecording(vi.fn());
    expect(hasWarmSpeakMicrophone()).toBe(false);
    vi.advanceTimersByTime(300);
    first.cancel();

    expect(env.audioContext.sourceDisconnect).toHaveBeenCalledTimes(1);
    expect(env.audioContext.analyserDisconnect).toHaveBeenCalledTimes(1);
    expect(env.audioContext.close).toHaveBeenCalledTimes(1);
    expect(env.createdStreams[0].track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
    expect(hasWarmSpeakMicrophone()).toBe(false);

    // Immediate second hold acquires a brand-new stream and captures audible speech (not silent).
    const second = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(env.createdStreams).toHaveLength(2);
    expect(env.recorders[1].stream).toBe(env.createdStreams[1].stream);
    expect(env.recorders[1].stream).not.toBe(env.createdStreams[0].stream);

    vi.advanceTimersByTime(600);
    const outcome = await second.stop();

    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.kind !== 'clip') {
      throw new Error(`Expected audible clip on second hold, got ${JSON.stringify(outcome)}`);
    }
    expect(outcome.clip.durationSeconds).toBe(0.6);
    expect(env.createdStreams[1].track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('waits for async MediaRecorder stop on cancel before stopping tracks and starting the next getUserMedia', async () => {
    const env = installBrowserEnvironment({
      asyncStop: true,
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });

    const first = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(1);
    env.events.length = 0;

    first.cancel();

    // Meter closes synchronously, recorder.stop() was requested, tracks wait for recorder stop event.
    expect(env.audioContext.sourceDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.analyserDisconnect).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(env.createdStreams[0].track.stop).not.toHaveBeenCalled();

    // Immediate second hold creates/resumes AudioContext synchronously but defers getUserMedia.
    const secondStart = startSpeakRecording(vi.fn());
    expect(env.events).toEqual([
      'audioContext.close',
      'recorder.stopRequested',
      'audioContext.construct',
      'audioContext.resume',
    ]);
    expect(env.getUserMedia).toHaveBeenCalledTimes(1);
    expect(env.audioSession.type).toBe('auto');

    // Prior recorder finishes stopping: stops first stream tracks without clobbering 'auto',
    // then unblocks the second getUserMedia call.
    env.recorders[0].emitStop();
    expect(env.createdStreams[0].track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('auto');

    const second = await secondStart;
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(env.audioSessionTypeAtCapture).toEqual(['auto', 'auto']);

    second.cancel();
    env.recorders[1].emitStop();
    expect(env.createdStreams[1].track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('bounds async cancel teardown by a safety timeout if MediaRecorder never fires stop', async () => {
    const env = installBrowserEnvironment({
      asyncStop: true,
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });

    const first = await startSpeakRecording(vi.fn());
    first.cancel();
    expect(env.createdStreams[0].track.stop).not.toHaveBeenCalled();

    const secondStart = startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(1);

    // Broken browser recorder never dispatches stop; safety timeout cleans up and unblocks hold #2.
    await vi.advanceTimersByTimeAsync(150);

    expect(env.createdStreams[0].track.stop).toHaveBeenCalledOnce();
    const second = await secondStart;
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);

    second.cancel();
    await vi.advanceTimersByTimeAsync(150);
    expect(env.createdStreams[1].track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });
});

describe('Speak microphone single-use pre-warming and session lifecycle', () => {
  it('caches one warmed stream, consumes it once on the first hold, and acquires fresh streams on subsequent holds', async () => {
    let resolveWarm!: (stream: MediaStream) => void;
    const warmStream = createFakeStream();
    const secondStream = createFakeStream();
    const thirdStream = createFakeStream();
    let attempt = 0;
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
      getUserMedia: () => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<MediaStream>((resolve) => {
            resolveWarm = resolve;
          });
        }
        return Promise.resolve(attempt === 2 ? secondStream.stream : thirdStream.stream);
      },
    });

    expect(hasWarmSpeakMicrophone()).toBe(false);

    const warmPromise = warmSpeakMicrophone();
    expect(env.getUserMedia).toHaveBeenCalledOnce();

    // Concurrent warm calls reuse the in-flight promise without duplicate getUserMedia calls.
    expect(warmSpeakMicrophone()).toBe(warmPromise);
    expect(env.getUserMedia).toHaveBeenCalledOnce();

    resolveWarm(warmStream.stream);
    await warmPromise;
    expect(hasWarmSpeakMicrophone()).toBe(true);

    // Calling warmSpeakMicrophone again while already live is a no-op.
    await warmSpeakMicrophone();
    expect(env.getUserMedia).toHaveBeenCalledOnce();

    // First hold consumes the pre-warmed stream (zero extra getUserMedia calls) and detaches it.
    const first = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(warmStream.track.removeEventListener).toHaveBeenCalledWith(
      'ended',
      expect.any(Function),
    );

    vi.advanceTimersByTime(500);
    const firstOutcome = await first.stop();
    expect(firstOutcome.ok).toBe(true);
    expect(warmStream.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
    expect(env.audioContext.construct).toHaveBeenCalledTimes(1);
    expect(env.audioContext.close).toHaveBeenCalledTimes(1);

    // Second hold acquires a fresh stream and stops it on cancel.
    const second = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(hasWarmSpeakMicrophone()).toBe(false);
    second.cancel();
    expect(secondStream.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
    expect(env.audioContext.construct).toHaveBeenCalledTimes(2);
    expect(env.audioContext.close).toHaveBeenCalledTimes(2);

    // Third hold acquires a third fresh stream.
    const third = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(600);
    const thirdOutcome = await third.stop();
    expect(thirdOutcome.ok).toBe(true);
    expect(thirdStream.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
    expect(env.audioContext.construct).toHaveBeenCalledTimes(3);
    expect(env.audioContext.close).toHaveBeenCalledTimes(3);
  });

  it('swallows warm rejection silently and retries on startSpeakRecording without caching post-use streams', async () => {
    const firstGranted = createFakeStream();
    const secondGranted = createFakeStream();
    let attempt = 0;
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
      getUserMedia: () => {
        attempt += 1;
        if (attempt <= 2) {
          return Promise.reject(new Error('Permission denied'));
        }
        return Promise.resolve(attempt === 3 ? firstGranted.stream : secondGranted.stream);
      },
    });

    await expect(warmSpeakMicrophone()).resolves.toBeUndefined();
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(env.audioSession.type).toBe('playback');

    // Still denied when the user actively holds the button.
    await expect(startSpeakRecording(vi.fn())).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(env.audioContext.close).toHaveBeenCalledTimes(1);
    expect(env.audioSession.type).toBe('playback');

    // Later granted under user gesture: records once and releases tracks when finished.
    const first = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(500);
    const firstOutcome = await first.stop();
    expect(firstOutcome.ok).toBe(true);
    expect(env.getUserMedia).toHaveBeenCalledTimes(3);
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(firstGranted.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');

    // Next hold acquires a fresh stream rather than reusing the finished stream.
    const second = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(4);
    second.cancel();
    expect(secondGranted.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('immediately stops tracks when a pending warmSpeakMicrophone resolves after releaseSpeakMicrophone', async () => {
    let resolveStream!: (stream: MediaStream) => void;
    const env = installBrowserEnvironment({
      getUserMedia: () =>
        new Promise<MediaStream>((resolve) => {
          resolveStream = resolve;
        }),
    });

    const warmPromise = warmSpeakMicrophone();

    releaseSpeakMicrophone();
    expect(hasWarmSpeakMicrophone()).toBe(false);

    resolveStream(env.stream);
    await warmPromise;

    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
  });

  it('immediately stops tracks and closes AudioContext when a pending startSpeakRecording resolves after releaseSpeakMicrophone', async () => {
    let resolveWarmFailed!: () => void;
    let resolveCapture!: (stream: MediaStream) => void;
    let attempt = 0;
    const lateStream = createFakeStream();
    const env = installBrowserEnvironment({
      getUserMedia: () => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<MediaStream>((_resolve, reject) => {
            resolveWarmFailed = () => reject(new Error('non-gesture blocked'));
          });
        }
        return new Promise<MediaStream>((resolve) => {
          resolveCapture = resolve;
        });
      },
    });

    const warmPromise = warmSpeakMicrophone();
    resolveWarmFailed();
    await warmPromise;

    const startPromise = startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);

    releaseSpeakMicrophone();
    resolveCapture(lateStream.stream);

    await expect(startPromise).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(lateStream.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
  });

  it('discards ended, muted, or disabled cached tracks and acquires a fresh stream on startSpeakRecording', async () => {
    const endedNoEvent = createFakeStream();
    const fresh1 = createFakeStream();
    const endedWithEvent = createFakeStream();
    const fresh2 = createFakeStream();
    const mutedWarm = createFakeStream();
    const fresh3 = createFakeStream();
    const disabledWarm = createFakeStream();
    const fresh4 = createFakeStream();
    const streams = [
      endedNoEvent.stream,
      fresh1.stream,
      endedWithEvent.stream,
      fresh2.stream,
      mutedWarm.stream,
      fresh3.stream,
      disabledWarm.stream,
      fresh4.stream,
    ];
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      sampleValue: 0.25,
      getUserMedia: () => Promise.resolve(streams.shift()!),
    });

    // Case 1: track readyState transitions to ended without firing an event.
    await warmSpeakMicrophone();
    expect(hasWarmSpeakMicrophone()).toBe(true);
    endedNoEvent.track.readyState = 'ended';
    expect(hasWarmSpeakMicrophone()).toBe(false);

    const rec1 = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(endedNoEvent.track.stop).toHaveBeenCalledOnce();
    rec1.cancel();
    expect(fresh1.track.stop).toHaveBeenCalledOnce();

    // Case 2: track dispatches the ended event while idle in cache.
    await warmSpeakMicrophone();
    expect(hasWarmSpeakMicrophone()).toBe(true);
    endedWithEvent.track.emitEnded();
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(endedWithEvent.track.stop).toHaveBeenCalledOnce();

    const rec2 = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(4);
    rec2.cancel();
    expect(fresh2.track.stop).toHaveBeenCalledOnce();

    // Case 3: cached track becomes muted.
    await warmSpeakMicrophone();
    expect(hasWarmSpeakMicrophone()).toBe(true);
    mutedWarm.track.muted = true;
    expect(hasWarmSpeakMicrophone()).toBe(false);

    const rec3 = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(6);
    expect(mutedWarm.track.stop).toHaveBeenCalledOnce();
    rec3.cancel();
    expect(fresh3.track.stop).toHaveBeenCalledOnce();

    // Case 4: cached track becomes disabled.
    await warmSpeakMicrophone();
    expect(hasWarmSpeakMicrophone()).toBe(true);
    disabledWarm.track.enabled = false;
    expect(hasWarmSpeakMicrophone()).toBe(false);

    const rec4 = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(8);
    expect(disabledWarm.track.stop).toHaveBeenCalledOnce();
    rec4.cancel();
    expect(fresh4.track.stop).toHaveBeenCalledOnce();
  });

  it('consumes an in-flight warm getUserMedia directly when startSpeakRecording is called before warm completes', async () => {
    let resolveWarm!: (stream: MediaStream) => void;
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
      getUserMedia: () =>
        new Promise<MediaStream>((resolve) => {
          resolveWarm = resolve;
        }),
    });

    const warmPromise = warmSpeakMicrophone();
    const startPromise = startSpeakRecording(vi.fn());

    // Only one getUserMedia request is issued while AudioContext is still activated synchronously.
    expect(env.getUserMedia).toHaveBeenCalledOnce();
    expect(env.audioContext.construct).toHaveBeenCalledOnce();
    expect(env.audioContext.resume).toHaveBeenCalledOnce();

    resolveWarm(env.stream);
    await warmPromise;
    const active = await startPromise;
    expect(hasWarmSpeakMicrophone()).toBe(false);

    vi.advanceTimersByTime(500);
    const outcome = await active.stop();

    expect(outcome.ok).toBe(true);
    expect(env.getUserMedia).toHaveBeenCalledOnce();
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
    expect(hasWarmSpeakMicrophone()).toBe(false);
  });

  it('falls back to a fresh getUserMedia under user gesture when a shared in-flight warm fails', async () => {
    let rejectWarm!: (error: Error) => void;
    const fresh = createFakeStream();
    let attempt = 0;
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
      getUserMedia: () => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<MediaStream>((_resolve, reject) => {
            rejectWarm = reject;
          });
        }
        return Promise.resolve(fresh.stream);
      },
    });

    const warmPromise = warmSpeakMicrophone();
    const startPromise = startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledOnce();

    rejectWarm(new Error('gesture required'));
    await warmPromise;

    const active = await startPromise;
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(hasWarmSpeakMicrophone()).toBe(false);

    active.cancel();
    expect(fresh.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('does not retry a third getUserMedia when a concurrent second caller loses an in-flight warm stream and its own fresh request rejects', async () => {
    let resolveWarm!: (stream: MediaStream) => void;
    const warmStream = createFakeStream();
    let attempt = 0;
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
      getUserMedia: () => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<MediaStream>((resolve) => {
            resolveWarm = resolve;
          });
        }
        return Promise.reject(new Error('Permission denied'));
      },
    });

    const warmPromise = warmSpeakMicrophone();
    const firstStart = startSpeakRecording(vi.fn());
    const secondStart = startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(1);

    resolveWarm(warmStream.stream);
    await warmPromise;

    const firstActive = await firstStart;
    await expect(secondStart).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(warmStream.track.stop).not.toHaveBeenCalled();

    firstActive.cancel();
    expect(warmStream.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('stops a pre-warmed stream and restores playback when MediaRecorder fails to start', async () => {
    const env = installBrowserEnvironment({
      audioSessionType: 'playback',
      throwOnRecorderStart: true,
    });

    await warmSpeakMicrophone();
    expect(hasWarmSpeakMicrophone()).toBe(true);

    await expect(startSpeakRecording(vi.fn())).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(env.audioSession.type).toBe('playback');
  });

  it('hands an in-flight getUserMedia stream cleanly to a second hold when the first hold aborts before resolution', async () => {
    let attempt = 0;
    let resolveCapture!: (stream: MediaStream) => void;
    const firstStream = createFakeStream();
    const nextStream = createFakeStream();
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
      getUserMedia: () => {
        attempt += 1;
        if (attempt === 1) {
          return Promise.reject(new Error('gesture required'));
        }
        if (attempt === 2) {
          return new Promise<MediaStream>((resolve) => {
            resolveCapture = resolve;
          });
        }
        return Promise.resolve(nextStream.stream);
      },
    });

    // Establish an active Speak session whose non-gesture warm failed.
    await warmSpeakMicrophone();
    expect(env.getUserMedia).toHaveBeenCalledTimes(1);
    expect(hasWarmSpeakMicrophone()).toBe(false);

    // Hold #1 starts getUserMedia, then aborts before it resolves.
    const abort1 = new AbortController();
    const start1 = startSpeakRecording(vi.fn(), abort1.signal);
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    abort1.abort();

    // Hold #2 starts before Hold #1's getUserMedia resolves: shares the single in-flight request.
    const abort2 = new AbortController();
    const start2 = startSpeakRecording(vi.fn(), abort2.signal);
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);

    resolveCapture(firstStream.stream);
    await expect(start1).rejects.toThrow(MIC_ACCESS_ERROR);
    const active2 = await start2;

    expect(env.recorderConstruct).toHaveBeenCalledTimes(1);
    expect(env.audioContext.close).toHaveBeenCalledTimes(1);
    expect(firstStream.track.stop).not.toHaveBeenCalled();
    expect(hasWarmSpeakMicrophone()).toBe(false);

    vi.advanceTimersByTime(500);
    const outcome = await active2.stop();
    expect(outcome.ok).toBe(true);
    expect(firstStream.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');

    // A later hold requests a brand-new stream rather than reusing the finished stream.
    const active3 = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(3);
    active3.cancel();
    expect(nextStream.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('stops tracks and restores playback without caching when an aborted hold has no follow-up hold', async () => {
    let attempt = 0;
    let resolveCapture!: (stream: MediaStream) => void;
    const abortedStream = createFakeStream();
    const freshStream = createFakeStream();
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
      getUserMedia: () => {
        attempt += 1;
        if (attempt === 1) {
          return Promise.reject(new Error('gesture required'));
        }
        if (attempt === 2) {
          return new Promise<MediaStream>((resolve) => {
            resolveCapture = resolve;
          });
        }
        return Promise.resolve(freshStream.stream);
      },
    });

    await warmSpeakMicrophone();
    const abort = new AbortController();
    const abortedStart = startSpeakRecording(vi.fn(), abort.signal);
    abort.abort();

    resolveCapture(abortedStream.stream);
    await expect(abortedStart).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.recorderConstruct).not.toHaveBeenCalled();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(abortedStream.track.stop).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(env.audioSession.type).toBe('playback');

    // Next hold acquires a fresh stream.
    const next = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(3);
    next.cancel();
    expect(freshStream.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('stops tracks and restores playback without caching when a hold joining an in-flight warm aborts with no other waiter', async () => {
    let resolveWarm!: (stream: MediaStream) => void;
    const warmStream = createFakeStream();
    const env = installBrowserEnvironment({
      audioSessionType: 'playback',
      getUserMedia: () =>
        new Promise<MediaStream>((resolve) => {
          resolveWarm = resolve;
        }),
    });

    const warmPromise = warmSpeakMicrophone();
    const abort = new AbortController();
    const abortedStart = startSpeakRecording(vi.fn(), abort.signal);
    abort.abort();

    resolveWarm(warmStream.stream);
    await expect(abortedStart).rejects.toThrow(MIC_ACCESS_ERROR);
    await warmPromise;

    expect(env.recorderConstruct).not.toHaveBeenCalled();
    expect(warmStream.track.stop).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(env.audioSession.type).toBe('playback');
  });

  it('isolates a concurrent MediaRecorder failure on its own stream without stopping an active recording stream', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
      throwOnRecorderStart: (attempt) => attempt === 2,
    });

    await warmSpeakMicrophone();
    const active = await startSpeakRecording(vi.fn());
    expect(hasWarmSpeakMicrophone()).toBe(false);

    // Concurrent second start acquires its own fresh stream and fails without harming recording #1.
    await expect(startSpeakRecording(vi.fn())).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(env.createdStreams[0].track.stop).not.toHaveBeenCalled();
    expect(env.createdStreams[1].track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('auto');

    vi.advanceTimersByTime(500);
    const outcome = await active.stop();
    expect(outcome.ok).toBe(true);
    expect(env.createdStreams[0].track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('resolves warmSpeakMicrophone silently when browser media APIs are unavailable', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('MediaRecorder', undefined);

    await expect(warmSpeakMicrophone()).resolves.toBeUndefined();
    expect(hasWarmSpeakMicrophone()).toBe(false);
  });

  it('supports test controllers without warm/release hooks and with optional warm/release hooks', async () => {
    // Controller without warm/release resolves immediately.
    (globalThis as SpeakRecorderWindow).__vextoSpeakRecorder = {
      start: vi.fn(),
    };
    await expect(warmSpeakMicrophone()).resolves.toBeUndefined();
    releaseSpeakMicrophone();

    // Controller with warm/release deduplicates in-flight warm, swallows rejections, and invokes release.
    let resolveWarm!: () => void;
    const warm = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveWarm = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error('warm failed'));
    const release = vi.fn();

    (globalThis as SpeakRecorderWindow).__vextoSpeakRecorder = {
      warm,
      release,
      start: vi.fn(),
    };

    const firstWarm = warmSpeakMicrophone();
    expect(warm).toHaveBeenCalledTimes(1);
    expect(warmSpeakMicrophone()).toBe(firstWarm);

    resolveWarm();
    await firstWarm;

    // Rejected controller.warm() is silently swallowed.
    await expect(warmSpeakMicrophone()).resolves.toBeUndefined();

    // Releasing during an in-flight controller.warm() invalidates the pending warm and calls release().
    let resolveLateWarm!: () => void;
    warm.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveLateWarm = resolve;
        }),
    );
    const lateWarm = warmSpeakMicrophone();
    releaseSpeakMicrophone();
    expect(release).toHaveBeenCalledOnce();

    resolveLateWarm();
    await lateWarm;
  });
});

describe('Speak navigator.audioSession management', () => {
  it('switches navigator.audioSession.type to auto before calling getUserMedia', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });

    await warmSpeakMicrophone();

    expect(env.getUserMedia).toHaveBeenCalledOnce();
    expect(env.audioSessionTypeAtCapture).toEqual(['auto']);
    expect(env.audioSession.type).toBe('auto');
  });

  it('restores navigator.audioSession.type to playback when releaseSpeakMicrophone stops a warmed stream', async () => {
    const env = installBrowserEnvironment({ audioSessionType: 'play-and-record' });

    await warmSpeakMicrophone();
    releaseSpeakMicrophone();

    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('restores navigator.audioSession.type to playback on releaseSpeakMicrophone even without a cached stream', () => {
    const env = installBrowserEnvironment({ audioSessionType: 'play-and-record' });

    releaseSpeakMicrophone();

    expect(env.audioSession.type).toBe('playback');
  });

  it('activates a Speak session in playback mode without calling getUserMedia and releases tracks after each direct hold', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'play-and-record',
      sampleValue: 0.25,
    });

    activateSpeakMicrophoneSession();
    expect(env.getUserMedia).not.toHaveBeenCalled();
    expect(env.audioSession.type).toBe('playback');
    expect(hasWarmSpeakMicrophone()).toBe(false);

    const first = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledOnce();
    expect(env.audioSessionTypeAtCapture).toEqual(['auto']);
    vi.advanceTimersByTime(500);
    const firstOutcome = await first.stop();
    expect(firstOutcome.ok).toBe(true);
    expect(env.createdStreams[0].track.stop).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(env.audioSession.type).toBe('playback');

    // Same-question re-record acquires a fresh stream cleanly.
    const second = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(env.audioSessionTypeAtCapture).toEqual(['auto', 'auto']);
    second.cancel();
    expect(env.createdStreams[1].track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('suspends cached tracks for playback, restores playback audioSession, and keeps the session active for later capture', async () => {
    const first = createFakeStream();
    const second = createFakeStream();
    const streams = [first.stream, second.stream];
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
      getUserMedia: () => Promise.resolve(streams.shift()!),
    });

    await warmSpeakMicrophone();
    expect(hasWarmSpeakMicrophone()).toBe(true);
    expect(env.audioSession.type).toBe('auto');

    suspendSpeakMicrophoneForPlayback();
    expect(first.track.stop).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(env.audioSession.type).toBe('playback');
    expect(isSpeakMicrophoneSessionActive()).toBe(true);

    // Subsequent direct hold acquires a fresh stream and releases it on cancel while keeping session active.
    const active = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(env.audioSessionTypeAtCapture).toEqual(['auto', 'auto']);
    active.cancel();
    expect(second.track.stop).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(env.audioSession.type).toBe('playback');
    expect(isSpeakMicrophoneSessionActive()).toBe(true);
  });

  it('invalidates in-flight warm and capture requests on suspendSpeakMicrophoneForPlayback without leaking tracks', async () => {
    let resolveWarm!: (stream: MediaStream) => void;
    let resolveCapture!: (stream: MediaStream) => void;
    const warmStream = createFakeStream();
    const captureStream = createFakeStream();
    let attempt = 0;
    const env = installBrowserEnvironment({
      audioSessionType: 'playback',
      getUserMedia: () => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<MediaStream>((resolve) => {
            resolveWarm = resolve;
          });
        }
        return new Promise<MediaStream>((resolve) => {
          resolveCapture = resolve;
        });
      },
    });

    const warmPromise = warmSpeakMicrophone();
    expect(env.audioSession.type).toBe('auto');

    suspendSpeakMicrophoneForPlayback();
    expect(env.audioSession.type).toBe('playback');

    resolveWarm(warmStream.stream);
    await warmPromise;
    expect(warmStream.track.stop).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(env.audioSession.type).toBe('playback');

    // In-flight startSpeakRecording interrupted by playback suspension also stops late tracks.
    const startPromise = startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(env.audioSession.type).toBe('auto');

    suspendSpeakMicrophoneForPlayback();
    expect(env.audioSession.type).toBe('playback');

    resolveCapture(captureStream.stream);
    await expect(startPromise).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(captureStream.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
  });

  it('notifies controller.suspend on suspendSpeakMicrophoneForPlayback and falls back to controller.release', () => {
    const env = installBrowserEnvironment({ audioSessionType: 'play-and-record' });
    const suspend = vi.fn();
    const release = vi.fn();

    (globalThis as SpeakRecorderWindow).__vextoSpeakRecorder = {
      suspend,
      release,
      start: vi.fn(),
    };
    suspendSpeakMicrophoneForPlayback();
    expect(suspend).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    expect(env.audioSession.type).toBe('playback');

    env.audioSession.type = 'auto';
    (globalThis as SpeakRecorderWindow).__vextoSpeakRecorder = {
      release,
      start: vi.fn(),
    };
    suspendSpeakMicrophoneForPlayback();
    expect(release).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('tracks session activation across activate, suspend, warm, and release', async () => {
    installBrowserEnvironment({ audioSessionType: 'playback' });

    expect(isSpeakMicrophoneSessionActive()).toBe(false);

    activateSpeakMicrophoneSession();
    expect(isSpeakMicrophoneSessionActive()).toBe(true);

    suspendSpeakMicrophoneForPlayback();
    expect(isSpeakMicrophoneSessionActive()).toBe(true);

    await warmSpeakMicrophone();
    expect(isSpeakMicrophoneSessionActive()).toBe(true);
    expect(hasWarmSpeakMicrophone()).toBe(true);

    releaseSpeakMicrophone();
    expect(isSpeakMicrophoneSessionActive()).toBe(false);
    expect(hasWarmSpeakMicrophone()).toBe(false);
  });

  it('restores navigator.audioSession.type from playback back to auto when consuming a pre-warmed stream', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });

    await warmSpeakMicrophone();
    expect(hasWarmSpeakMicrophone()).toBe(true);
    expect(env.audioSession.type).toBe('auto');

    // Simulate another audio source switching audioSession back to playback while the stream is cached.
    env.audioSession.type = 'playback';

    const active = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('auto');
    expect(hasWarmSpeakMicrophone()).toBe(false);

    active.cancel();
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
  });

  it('switches navigator.audioSession.type to auto before constructing AudioContext when interrupting playback', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
    });

    const active = await startSpeakRecording(vi.fn());

    expect(env.audioSessionTypeAtConstruct).toEqual(['auto']);
    expect(env.audioSessionTypeAtCapture).toEqual(['auto']);
    expect(env.audioSession.type).toBe('auto');

    active.cancel();
    expect(env.audioSession.type).toBe('playback');
  });

  it('re-resumes AudioContext after getUserMedia resolves when a route transition suspends it', async () => {
    let resolveStream!: (stream: MediaStream) => void;
    let resumeCalls = 0;
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      audioSessionType: 'playback',
      sampleValue: 0.25,
      getUserMedia: () =>
        new Promise<MediaStream>((resolve) => {
          resolveStream = resolve;
        }),
      onAudioContextResume: ({ setState }) => {
        resumeCalls += 1;
        if (resumeCalls >= 2) {
          setState('running');
        }
      },
    });

    const startPromise = startSpeakRecording(vi.fn());
    expect(env.audioSessionTypeAtConstruct).toEqual(['auto']);
    expect(env.audioContext.resume).toHaveBeenCalledTimes(1);

    // Simulate OS/iOS audio route switch from playback to capture suspending the AudioContext.
    env.audioContext.setState('suspended');
    resolveStream(env.stream);

    const active = await startPromise;
    expect(env.audioContext.resume).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(600);
    const outcome = await active.stop();
    expect(outcome.ok).toBe(true);
    expect(env.getFloatTimeDomainData).toHaveBeenCalled();
    expect(env.audioSession.type).toBe('playback');
  });
});
