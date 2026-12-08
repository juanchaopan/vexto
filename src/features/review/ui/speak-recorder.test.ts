// Unit tests for browser audio capture, session microphone pre-warming/reuse, lifecycle release,
// and local prechecks in Speak review: synchronous AudioContext activation before getUserMedia,
// cleanup on failures and cancel, minimum duration enforcement, silence detection when running,
// avoiding false silence while suspended, and zero track leaks across races and test controllers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activateSpeakMicrophoneSession,
  hasWarmSpeakMicrophone,
  isSpeakMicrophoneSessionActive,
  MIC_ACCESS_ERROR,
  NO_SPEECH_ERROR,
  releaseSpeakMicrophone,
  startSpeakRecording,
  suspendSpeakMicrophoneForPlayback,
  TOO_SHORT_ERROR,
  warmSpeakMicrophone,
  type SpeakRecorderWindow,
} from './speak-recorder.ts';

type RecorderListener = (event: { data?: Blob }) => void;

type FakeTrack = {
  readyState: MediaStreamTrackState;
  stop: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  emitEnded: () => void;
};

function createFakeStream(): { stream: MediaStream; track: FakeTrack } {
  const endedListeners = new Set<() => void>();
  const track: FakeTrack = {
    readyState: 'live',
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
  audioContextState?: AudioContextState;
  audioSessionType?: string;
  getUserMedia?: () => Promise<MediaStream>;
  onAudioContextResume?: (context: { setState: (state: AudioContextState) => void }) => void;
  sampleValue?: number;
  throwOnRecorderStart?: boolean | ((attempt: number) => boolean);
};

function installBrowserEnvironment(options: EnvironmentOptions = {}) {
  const events: string[] = [];
  const audioSessionTypeAtConstruct: string[] = [];
  const audioSessionTypeAtCapture: string[] = [];
  const audioSession = { type: options.audioSessionType ?? 'auto' };
  const { stream, track } = createFakeStream();
  const sampleValue = options.sampleValue ?? 0;

  let currentAudioContextState: AudioContextState = options.audioContextState ?? 'running';
  const getFloatTimeDomainData = vi.fn();
  const construct = vi.fn();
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
    get state(): AudioContextState {
      return currentAudioContextState;
    }

    resume = resume;
    close = () => {
      currentAudioContextState = 'closed';
      return close();
    };
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
    createAnalyser = vi.fn(() => ({
      fftSize: 2048,
      getFloatTimeDomainData: (buffer: Float32Array) => {
        getFloatTimeDomainData(buffer);
        buffer.fill(sampleValue);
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
    private listeners = new Map<string, Set<RecorderListener>>();

    constructor(_stream: MediaStream, init?: MediaRecorderOptions) {
      recorderConstruct();
      this.mimeType = init?.mimeType ?? 'audio/webm';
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

    stop() {
      this.state = 'inactive';
      const chunk = new Blob([new Uint8Array([1, 2, 3, 4])], { type: this.mimeType });
      for (const listener of this.listeners.get('dataavailable') ?? []) {
        listener({ data: chunk });
      }
      for (const listener of this.listeners.get('stop') ?? []) {
        listener({});
      }
    }
  }

  const getUserMedia = vi.fn(() => {
    events.push('getUserMedia');
    audioSessionTypeAtCapture.push(audioSession.type);
    return options.getUserMedia ? options.getUserMedia() : Promise.resolve(stream);
  });

  vi.stubGlobal('navigator', { audioSession, mediaDevices: { getUserMedia } });
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:speak-clip');

  return {
    events,
    audioSession,
    audioSessionTypeAtConstruct,
    audioSessionTypeAtCapture,
    track,
    stream,
    getUserMedia,
    recorderConstruct,
    audioContext: {
      construct,
      resume,
      close,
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

describe('startSpeakRecording (browser capture)', () => {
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

  it('closes the pre-created AudioContext and rejects with MIC_ACCESS_ERROR when getUserMedia rejects', async () => {
    const env = installBrowserEnvironment({
      getUserMedia: () => Promise.reject(new Error('Permission denied')),
    });

    await expect(startSpeakRecording(vi.fn())).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.audioContext.close).toHaveBeenCalledOnce();
  });

  it('closes the pre-created AudioContext and stops tracks when MediaRecorder fails to start', async () => {
    const env = installBrowserEnvironment({ throwOnRecorderStart: true });

    await expect(startSpeakRecording(vi.fn())).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
  });

  it('rejects clips shorter than MIN_RECORD_MS and cleans up tracks and AudioContext', async () => {
    const env = installBrowserEnvironment({ audioContextState: 'running', sampleValue: 0.25 });

    const active = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(150);
    const outcome = await active.stop();

    expect(outcome).toEqual({ ok: false, message: TOO_SHORT_ERROR });
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
  });

  it('rejects silent audio when AudioContext is running', async () => {
    const env = installBrowserEnvironment({ audioContextState: 'running', sampleValue: 0 });

    const active = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(600);
    const outcome = await active.stop();

    expect(outcome).toEqual({ ok: false, message: NO_SPEECH_ERROR });
    expect(env.getFloatTimeDomainData).toHaveBeenCalled();
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
  });

  it('returns the recorded clip when AudioContext is running with audible speech', async () => {
    const env = installBrowserEnvironment({ audioContextState: 'running', sampleValue: 0.25 });

    const active = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(800);
    const outcome = await active.stop();

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.clip.blob).toBeInstanceOf(Blob);
    expect(outcome.clip.blob.size).toBe(4);
    expect(outcome.clip.mimeType).toBe('audio/webm;codecs=opus');
    expect(outcome.clip.durationSeconds).toBe(0.8);
    expect(outcome.clip.objectUrl).toBe('blob:speak-clip');
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
  });

  it('returns the clip without falsely rejecting as silent when AudioContext stays suspended', async () => {
    const env = installBrowserEnvironment({ audioContextState: 'suspended', sampleValue: 0 });

    const active = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(800);
    const outcome = await active.stop();

    expect(env.getFloatTimeDomainData).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.clip.blob.size).toBe(4);
    expect(outcome.clip.durationSeconds).toBe(0.8);
    expect(outcome.clip.objectUrl).toBe('blob:speak-clip');
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
  });

  it('stops media tracks and closes AudioContext on cancel', async () => {
    const env = installBrowserEnvironment({ audioContextState: 'running', sampleValue: 0.25 });

    const active = await startSpeakRecording(vi.fn());
    active.cancel();

    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
  });

  it('stops tracks and closes AudioContext without opening MediaRecorder when a standalone start is aborted', async () => {
    let resolveStream!: (stream: MediaStream) => void;
    const env = installBrowserEnvironment({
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
  });
});

describe('Speak microphone pre-warming and session reuse', () => {
  it('acquires once on warmSpeakMicrophone, deduplicates concurrent calls, and reuses the stream across stop and cancel', async () => {
    let resolveStream!: (stream: MediaStream) => void;
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      sampleValue: 0.25,
      getUserMedia: () =>
        new Promise<MediaStream>((resolve) => {
          resolveStream = resolve;
        }),
    });

    expect(hasWarmSpeakMicrophone()).toBe(false);

    const warmPromise = warmSpeakMicrophone();
    expect(env.getUserMedia).toHaveBeenCalledOnce();

    // Concurrent warm calls reuse the in-flight promise without duplicate getUserMedia calls.
    expect(warmSpeakMicrophone()).toBe(warmPromise);
    expect(env.getUserMedia).toHaveBeenCalledOnce();

    resolveStream(env.stream);
    await warmPromise;

    expect(hasWarmSpeakMicrophone()).toBe(true);

    // Calling warmSpeakMicrophone again while already live is a no-op.
    await warmSpeakMicrophone();
    expect(env.getUserMedia).toHaveBeenCalledOnce();

    // First recording reuses the warmed stream and opens/closes a fresh AudioContext.
    const first = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(500);
    const firstOutcome = await first.stop();
    expect(firstOutcome.ok).toBe(true);
    expect(env.getUserMedia).toHaveBeenCalledOnce();
    expect(env.track.stop).not.toHaveBeenCalled();
    expect(env.audioContext.construct).toHaveBeenCalledTimes(1);
    expect(env.audioContext.resume).toHaveBeenCalledTimes(1);
    expect(env.audioContext.close).toHaveBeenCalledTimes(1);

    // Second recording cancels without stopping the shared warm stream.
    const second = await startSpeakRecording(vi.fn());
    second.cancel();
    expect(env.getUserMedia).toHaveBeenCalledOnce();
    expect(env.track.stop).not.toHaveBeenCalled();
    expect(env.audioContext.construct).toHaveBeenCalledTimes(2);
    expect(env.audioContext.resume).toHaveBeenCalledTimes(2);
    expect(env.audioContext.close).toHaveBeenCalledTimes(2);

    // Third recording still reuses the same warmed stream with a fresh AudioContext.
    const third = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(600);
    const thirdOutcome = await third.stop();
    expect(thirdOutcome.ok).toBe(true);
    expect(env.getUserMedia).toHaveBeenCalledOnce();
    expect(env.track.stop).not.toHaveBeenCalled();
    expect(env.audioContext.construct).toHaveBeenCalledTimes(3);
    expect(env.audioContext.close).toHaveBeenCalledTimes(3);

    releaseSpeakMicrophone();
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
  });

  it('swallows warm rejection silently and retries on startSpeakRecording (failing if still denied, caching if later granted)', async () => {
    const recovered = createFakeStream();
    let attempt = 0;
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      sampleValue: 0.25,
      getUserMedia: () => {
        attempt += 1;
        if (attempt <= 2) {
          return Promise.reject(new Error('Permission denied'));
        }
        return Promise.resolve(recovered.stream);
      },
    });

    await expect(warmSpeakMicrophone()).resolves.toBeUndefined();
    expect(hasWarmSpeakMicrophone()).toBe(false);

    // Still denied when the user actively holds the button.
    await expect(startSpeakRecording(vi.fn())).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(env.audioContext.close).toHaveBeenCalledTimes(1);

    // Later granted under user gesture: succeeds and adopts the stream for the active session.
    const first = await startSpeakRecording(vi.fn());
    vi.advanceTimersByTime(500);
    const firstOutcome = await first.stop();
    expect(firstOutcome.ok).toBe(true);
    expect(env.getUserMedia).toHaveBeenCalledTimes(3);
    expect(hasWarmSpeakMicrophone()).toBe(true);
    expect(recovered.track.stop).not.toHaveBeenCalled();

    // Next recording reuses the newly adopted stream without calling getUserMedia again.
    const second = await startSpeakRecording(vi.fn());
    second.cancel();
    expect(env.getUserMedia).toHaveBeenCalledTimes(3);
    expect(recovered.track.stop).not.toHaveBeenCalled();

    releaseSpeakMicrophone();
    expect(recovered.track.stop).toHaveBeenCalledOnce();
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

  it('discards ended cached tracks and acquires a fresh stream on the next startSpeakRecording', async () => {
    const first = createFakeStream();
    const second = createFakeStream();
    const third = createFakeStream();
    const streams = [first.stream, second.stream, third.stream];
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      sampleValue: 0.25,
      getUserMedia: () => Promise.resolve(streams.shift()!),
    });

    await warmSpeakMicrophone();
    expect(hasWarmSpeakMicrophone()).toBe(true);

    // Case 1: track readyState transitions to ended without firing an event.
    first.track.readyState = 'ended';
    expect(hasWarmSpeakMicrophone()).toBe(false);

    const rec1 = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(first.track.stop).toHaveBeenCalledOnce();
    rec1.cancel();
    expect(second.track.stop).not.toHaveBeenCalled();
    expect(hasWarmSpeakMicrophone()).toBe(true);

    // Case 2: track dispatches the ended event while idle in cache.
    second.track.emitEnded();
    expect(hasWarmSpeakMicrophone()).toBe(false);
    expect(second.track.stop).toHaveBeenCalledOnce();

    const rec2 = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(3);
    rec2.cancel();
    expect(third.track.stop).not.toHaveBeenCalled();
    expect(hasWarmSpeakMicrophone()).toBe(true);

    releaseSpeakMicrophone();
    expect(third.track.stop).toHaveBeenCalledOnce();
  });

  it('shares an in-flight warm getUserMedia when startSpeakRecording is called before warm completes', async () => {
    let resolveWarm!: (stream: MediaStream) => void;
    const env = installBrowserEnvironment({
      audioContextState: 'running',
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
    vi.advanceTimersByTime(500);
    const outcome = await active.stop();

    expect(outcome.ok).toBe(true);
    expect(env.getUserMedia).toHaveBeenCalledOnce();
    expect(env.track.stop).not.toHaveBeenCalled();
    expect(hasWarmSpeakMicrophone()).toBe(true);
  });

  it('falls back to a fresh getUserMedia under user gesture when a shared in-flight warm fails', async () => {
    let rejectWarm!: (error: Error) => void;
    const fresh = createFakeStream();
    let attempt = 0;
    const env = installBrowserEnvironment({
      audioContextState: 'running',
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
    expect(hasWarmSpeakMicrophone()).toBe(true);

    active.cancel();
    expect(fresh.track.stop).not.toHaveBeenCalled();

    releaseSpeakMicrophone();
    expect(fresh.track.stop).toHaveBeenCalledOnce();
  });

  it('evicts and stops a cached warm stream when MediaRecorder fails to start', async () => {
    const env = installBrowserEnvironment({ throwOnRecorderStart: true });

    await warmSpeakMicrophone();
    expect(hasWarmSpeakMicrophone()).toBe(true);

    await expect(startSpeakRecording(vi.fn())).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.track.stop).toHaveBeenCalledOnce();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(hasWarmSpeakMicrophone()).toBe(false);
  });

  it('shares in-flight getUserMedia across an aborted start and immediate retry without opening a duplicate recorder or killing live tracks', async () => {
    let attempt = 0;
    let resolveCapture!: (stream: MediaStream) => void;
    const sessionStream = createFakeStream();
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      sampleValue: 0.25,
      getUserMedia: () => {
        attempt += 1;
        if (attempt === 1) {
          return Promise.reject(new Error('gesture required'));
        }
        return new Promise<MediaStream>((resolve) => {
          resolveCapture = resolve;
        });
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

    resolveCapture(sessionStream.stream);
    await expect(start1).rejects.toThrow(MIC_ACCESS_ERROR);
    const active2 = await start2;

    expect(env.recorderConstruct).toHaveBeenCalledTimes(1);
    expect(env.audioContext.close).toHaveBeenCalledTimes(1);
    expect(sessionStream.track.stop).not.toHaveBeenCalled();
    expect(hasWarmSpeakMicrophone()).toBe(true);

    vi.advanceTimersByTime(500);
    const outcome = await active2.stop();
    expect(outcome.ok).toBe(true);
    expect(sessionStream.track.stop).not.toHaveBeenCalled();

    // A later hold reuses the adopted session stream without calling getUserMedia again.
    const active3 = await startSpeakRecording(vi.fn());
    active3.cancel();
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(sessionStream.track.stop).not.toHaveBeenCalled();

    releaseSpeakMicrophone();
    expect(sessionStream.track.stop).toHaveBeenCalledOnce();
  });

  it('adopts the resolved stream into the active Speak session when an aborted hold has no follow-up hold', async () => {
    let attempt = 0;
    let resolveCapture!: (stream: MediaStream) => void;
    const sessionStream = createFakeStream();
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      sampleValue: 0.25,
      getUserMedia: () => {
        attempt += 1;
        if (attempt === 1) {
          return Promise.reject(new Error('gesture required'));
        }
        return new Promise<MediaStream>((resolve) => {
          resolveCapture = resolve;
        });
      },
    });

    await warmSpeakMicrophone();
    const abort = new AbortController();
    const abortedStart = startSpeakRecording(vi.fn(), abort.signal);
    abort.abort();

    resolveCapture(sessionStream.stream);
    await expect(abortedStart).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.recorderConstruct).not.toHaveBeenCalled();
    expect(env.audioContext.close).toHaveBeenCalledOnce();
    expect(sessionStream.track.stop).not.toHaveBeenCalled();
    expect(hasWarmSpeakMicrophone()).toBe(true);

    // Next hold reuses the adopted stream directly without calling getUserMedia again.
    const next = await startSpeakRecording(vi.fn());
    next.cancel();
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(sessionStream.track.stop).not.toHaveBeenCalled();

    releaseSpeakMicrophone();
    expect(sessionStream.track.stop).toHaveBeenCalledOnce();
  });

  it('does not stop tracks or evict the cached stream when a concurrent MediaRecorder start fails while another recorder is active', async () => {
    const env = installBrowserEnvironment({
      audioContextState: 'running',
      sampleValue: 0.25,
      throwOnRecorderStart: (attempt) => attempt === 2,
    });

    await warmSpeakMicrophone();
    const active = await startSpeakRecording(vi.fn());

    await expect(startSpeakRecording(vi.fn())).rejects.toThrow(MIC_ACCESS_ERROR);
    expect(env.track.stop).not.toHaveBeenCalled();
    expect(hasWarmSpeakMicrophone()).toBe(true);

    vi.advanceTimersByTime(500);
    const outcome = await active.stop();
    expect(outcome.ok).toBe(true);
    expect(env.track.stop).not.toHaveBeenCalled();

    releaseSpeakMicrophone();
    expect(env.track.stop).toHaveBeenCalledOnce();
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

  it('activates a Speak session in playback mode without calling getUserMedia and caches direct holds for re-recording', async () => {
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
    expect(env.track.stop).not.toHaveBeenCalled();
    expect(hasWarmSpeakMicrophone()).toBe(true);

    // Same-question re-record reuses the cached stream immediately without calling getUserMedia.
    const second = await startSpeakRecording(vi.fn());
    second.cancel();
    expect(env.getUserMedia).toHaveBeenCalledOnce();
    expect(env.track.stop).not.toHaveBeenCalled();

    releaseSpeakMicrophone();
    expect(env.track.stop).toHaveBeenCalledOnce();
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

    // Subsequent direct hold acquires a fresh stream and caches it because the session stays active.
    const active = await startSpeakRecording(vi.fn());
    expect(env.getUserMedia).toHaveBeenCalledTimes(2);
    expect(env.audioSessionTypeAtCapture).toEqual(['auto', 'auto']);
    active.cancel();
    expect(second.track.stop).not.toHaveBeenCalled();
    expect(hasWarmSpeakMicrophone()).toBe(true);

    releaseSpeakMicrophone();
    expect(second.track.stop).toHaveBeenCalledOnce();
    expect(env.audioSession.type).toBe('playback');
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

  it('restores navigator.audioSession.type from playback back to auto when reusing a cached stream', async () => {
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

    active.cancel();
    releaseSpeakMicrophone();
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
  });
});
