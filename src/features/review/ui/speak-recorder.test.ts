// Unit tests for browser audio capture and local prechecks in Speak review: synchronous
// AudioContext activation before getUserMedia, cleanup on failures and cancel, minimum duration
// enforcement, silence detection when running, and avoiding false silence while suspended.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MIC_ACCESS_ERROR,
  NO_SPEECH_ERROR,
  startSpeakRecording,
  TOO_SHORT_ERROR,
  type SpeakRecorderWindow,
} from './speak-recorder.ts';

type RecorderListener = (event: { data?: Blob }) => void;

type EnvironmentOptions = {
  audioContextState?: AudioContextState;
  getUserMedia?: () => Promise<MediaStream>;
  sampleValue?: number;
  throwOnRecorderStart?: boolean;
};

function installBrowserEnvironment(options: EnvironmentOptions = {}) {
  const events: string[] = [];
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  const sampleValue = options.sampleValue ?? 0;

  let audioContextState: AudioContextState = options.audioContextState ?? 'running';
  const getFloatTimeDomainData = vi.fn();
  const resume = vi.fn(() => {
    events.push('audioContext.resume');
    return Promise.resolve();
  });
  const close = vi.fn(() => {
    audioContextState = 'closed';
    return Promise.resolve();
  });

  class FakeAudioContext {
    get state(): AudioContextState {
      return audioContextState;
    }
    resume = resume;
    close = close;
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
    createAnalyser = vi.fn(() => ({
      fftSize: 2048,
      getFloatTimeDomainData: (buffer: Float32Array) => {
        getFloatTimeDomainData(buffer);
        buffer.fill(sampleValue);
      },
    }));

    constructor() {
      events.push('audioContext.construct');
    }
  }

  class FakeMediaRecorder {
    static isTypeSupported = vi.fn((mime: string) => mime === 'audio/webm;codecs=opus');
    state: RecordingState = 'inactive';
    mimeType: string;
    private listeners = new Map<string, Set<RecorderListener>>();

    constructor(_stream: MediaStream, init?: MediaRecorderOptions) {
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
      if (options.throwOnRecorderStart) {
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
    return options.getUserMedia ? options.getUserMedia() : Promise.resolve(stream);
  });

  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:speak-clip');

  return {
    events,
    track,
    stream,
    audioContext: { resume, close },
    getFloatTimeDomainData,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  delete (globalThis as SpeakRecorderWindow).__vextoSpeakRecorder;
});

afterEach(() => {
  delete (globalThis as SpeakRecorderWindow).__vextoSpeakRecorder;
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
});
