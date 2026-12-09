'use client';

// Browser audio capture, audio session routing, single-use microphone pre-warming, playback
// suspension, complete teardown, and local prechecks for Speak review (.docs/design/rules.md,
// Speak, and .docs/design/screens.md, Speak): records natively with MediaRecorder without
// transcoding, sets `navigator.audioSession.type` to `'auto'` before opening AudioContext,
// calling `getUserMedia`, or consuming a pre-warmed stream, restores `'playback'` when entering a
// session, suspending for playback, completing or cancelling a recording, or releasing the
// microphone, consumes each pre-warmed MediaStream at most once so subsequent recordings acquire a
// fresh stream after prior AudioContext/MediaRecorder/track teardown, monitors peak and RMS levels
// with AudioContext + AnalyserNode (resuming if a route transition suspends the context), enforces
// the 10-second timeout and 250-millisecond minimum, classifies silent clips so callers can
// auto-submit an empty answer, and keeps audio only in memory. Automated tests can supply a
// deterministic controller via `globalThis.__vextoSpeakRecorder`.
import { setAudioSessionType } from '../../../lib/ui/audio-session.ts';

export const MAX_RECORD_MS = 10_000;
export const MIN_RECORD_MS = 250;
export const SILENCE_RMS_THRESHOLD = 0.004;
export const SILENCE_PEAK_THRESHOLD = 0.02;

export const MIC_ACCESS_ERROR = 'Microphone access is needed for Speak review.';
export const TOO_SHORT_ERROR = 'Recording was too short. Hold and try again.';
export const TIMEOUT_ERROR = 'Recording reached the 10s limit. Hold and try again.';

const METER_INTERVAL_MS = 50;
const CANCEL_STOP_TIMEOUT_MS = 150;
const PREFERRED_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'] as const;

export type RecordedClip = {
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
};

export type RecordingOutcome =
  | { ok: true; kind: 'clip'; clip: RecordedClip }
  | { ok: true; kind: 'silent' }
  | { ok: false; reason: 'too-short' | 'timeout' | 'mic'; message: string };

export type ActiveRecording = {
  stop(): Promise<RecordingOutcome>;
  cancel(): void;
};

export type SpeakRecorderController = {
  warm?(): Promise<void>;
  suspend?(): void;
  release?(): void;
  start(
    onAutoStop: (outcome: RecordingOutcome) => void,
    signal?: AbortSignal,
  ): Promise<ActiveRecording>;
};

export type SpeakRecorderWindow = typeof globalThis & {
  __vextoSpeakRecorder?: SpeakRecorderController;
};

function pickMimeType(): string {
  if (typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  return PREFERRED_MIMES.find((mime) => MediaRecorder.isTypeSupported(mime)) ?? '';
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

function getController(): SpeakRecorderController | undefined {
  return (globalThis as SpeakRecorderWindow).__vextoSpeakRecorder;
}

function hasBrowserCaptureSupport(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined'
  );
}

function isStreamLive(stream: MediaStream): boolean {
  const tracks = stream.getTracks();
  return (
    tracks.length > 0 &&
    tracks.every((track) => track.readyState === 'live' && track.enabled !== false && !track.muted)
  );
}

function requestAudioStream(): Promise<MediaStream> {
  setAudioSessionType('auto');
  try {
    return navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    return Promise.reject(error);
  }
}

type InFlightAudioRequest = {
  generation: number;
  fromWarm: boolean;
  waiters: number;
  consumed: boolean;
  promise: Promise<MediaStream>;
};

// Session-scoped microphone state. A pre-warmed stream is cached untouched until consumed by one
// recording or cleared on playback/release; a monotonic generation prevents late getUserMedia
// resolutions from leaking tracks after releaseSpeakMicrophone() or
// suspendSpeakMicrophoneForPlayback().
let sessionActive = false;
let sessionGeneration = 0;
let cachedStream: MediaStream | null = null;
let cachedStreamCleanup: (() => void) | null = null;
let inFlightWarmPromise: Promise<void> | null = null;
let inFlightAudioRequest: InFlightAudioRequest | null = null;
let activeCaptureCount = 0;
const activeRecorderStreams = new Map<MediaStream, number>();
const pendingTeardowns = new Set<Promise<void>>();

function retainRecorderStream(stream: MediaStream): void {
  activeRecorderStreams.set(stream, (activeRecorderStreams.get(stream) ?? 0) + 1);
}

function unretainRecorderStream(stream: MediaStream): void {
  const remaining = (activeRecorderStreams.get(stream) ?? 0) - 1;
  if (remaining > 0) {
    activeRecorderStreams.set(stream, remaining);
  } else {
    activeRecorderStreams.delete(stream);
  }
}

function hasActiveRecorders(stream: MediaStream): boolean {
  return (activeRecorderStreams.get(stream) ?? 0) > 0;
}

function isMicrophoneBusy(): boolean {
  return (
    activeCaptureCount > 0 ||
    activeRecorderStreams.size > 0 ||
    inFlightAudioRequest !== null ||
    cachedStream !== null
  );
}

function restorePlaybackIfIdle(expectedGeneration: number): void {
  if (sessionGeneration === expectedGeneration && !isMicrophoneBusy()) {
    setAudioSessionType('playback');
  }
}

function detachCachedStreamListeners(): void {
  cachedStreamCleanup?.();
  cachedStreamCleanup = null;
}

function clearCachedStream(): void {
  const stream = cachedStream;
  cachedStream = null;
  detachCachedStreamListeners();
  if (stream) {
    stopTracks(stream);
  }
}

function setCachedStream(stream: MediaStream): void {
  if (cachedStream === stream) {
    return;
  }
  clearCachedStream();
  cachedStream = stream;
  const onEnded = () => {
    if (cachedStream === stream) {
      clearCachedStream();
      restorePlaybackIfIdle(sessionGeneration);
    }
  };
  const unsubscribers: Array<() => void> = [];
  for (const track of stream.getTracks()) {
    if (typeof track.addEventListener === 'function') {
      track.addEventListener('ended', onEnded);
      if (typeof track.removeEventListener === 'function') {
        unsubscribers.push(() => track.removeEventListener('ended', onEnded));
      }
    }
  }
  cachedStreamCleanup = () => {
    for (const unsubscribe of unsubscribers) {
      unsubscribe();
    }
  };
}

function peekLiveCachedStream(): MediaStream | null {
  if (!cachedStream) {
    return null;
  }
  if (!isStreamLive(cachedStream)) {
    clearCachedStream();
    return null;
  }
  return cachedStream;
}

// Transfers exclusive single-use ownership of a pre-warmed stream to one recording so it is never
// reused after a MediaRecorder or AudioContext has been attached to it.
function takeLiveCachedStream(): MediaStream | null {
  const stream = peekLiveCachedStream();
  if (!stream) {
    return null;
  }
  cachedStream = null;
  detachCachedStreamListeners();
  return stream;
}

function createPendingTeardown(): { complete: () => void } {
  let resolveTeardown!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveTeardown = resolve;
  });
  pendingTeardowns.add(promise);
  let completed = false;
  return {
    complete() {
      if (completed) {
        return;
      }
      completed = true;
      pendingTeardowns.delete(promise);
      resolveTeardown();
    },
  };
}

function waitForPendingTeardown(): Promise<void> {
  if (pendingTeardowns.size === 0) {
    return Promise.resolve();
  }
  const snapshot = [...pendingTeardowns];
  return new Promise<void>((resolve) => {
    let settled = false;
    const finishWait = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finishWait, CANCEL_STOP_TIMEOUT_MS);
    void Promise.all(snapshot).then(finishWait);
  });
}

/** Reports whether a Speak review microphone session is currently active. */
export function isSpeakMicrophoneSessionActive(): boolean {
  return sessionActive;
}

/** Reports whether a live pre-warmed microphone stream is currently cached for the active session. */
export function hasWarmSpeakMicrophone(): boolean {
  return sessionActive && cachedStream !== null && isStreamLive(cachedStream);
}

function cacheWarmStream(fetched: MediaStream): MediaStream {
  const existing = peekLiveCachedStream();
  if (existing) {
    if (existing !== fetched) {
      stopTracks(fetched);
    }
    return existing;
  }
  setCachedStream(fetched);
  return fetched;
}

function adoptCapturedStream(
  fetched: MediaStream,
  captureGeneration: number,
  entry: InFlightAudioRequest,
): MediaStream {
  if (sessionGeneration !== captureGeneration || !isStreamLive(fetched)) {
    stopTracks(fetched);
    throw new Error(MIC_ACCESS_ERROR);
  }
  // Streams handed to active recording waiters are consumed once and never cached.
  if (entry.waiters > 0) {
    return fetched;
  }
  if (entry.fromWarm && sessionActive) {
    return cacheWarmStream(fetched);
  }
  stopTracks(fetched);
  throw new Error(MIC_ACCESS_ERROR);
}

function getOrStartAudioRequest(generation: number, fromWarm: boolean): InFlightAudioRequest {
  if (inFlightAudioRequest && inFlightAudioRequest.generation === generation) {
    return inFlightAudioRequest;
  }
  const entry: InFlightAudioRequest = {
    generation,
    fromWarm,
    waiters: 0,
    consumed: false,
    promise: Promise.resolve() as unknown as Promise<MediaStream>,
  };
  entry.promise = requestAudioStream()
    .then(
      (stream) => adoptCapturedStream(stream, generation, entry),
      () => {
        throw new Error(MIC_ACCESS_ERROR);
      },
    )
    .finally(() => {
      if (inFlightAudioRequest === entry) {
        inFlightAudioRequest = null;
      }
      if (entry.fromWarm && entry.waiters === 0) {
        restorePlaybackIfIdle(generation);
      }
    });
  // Prevent unhandled rejections if every consumer stops observing after a generation reset.
  entry.promise.catch(() => undefined);
  inFlightAudioRequest = entry;
  return entry;
}

function trackWarm(generation: number, work: () => Promise<void>): Promise<void> {
  if (inFlightWarmPromise) {
    return inFlightWarmPromise;
  }
  let rawWarm: Promise<void>;
  try {
    rawWarm = Promise.resolve(work());
  } catch (error) {
    rawWarm = Promise.reject(error);
  }
  const warmPromise = rawWarm
    .catch(() => undefined)
    .finally(() => {
      if (inFlightWarmPromise === warmPromise) {
        inFlightWarmPromise = null;
      }
    });
  if (sessionActive && sessionGeneration === generation) {
    inFlightWarmPromise = warmPromise;
  }
  return warmPromise;
}

function warmWithController(
  controller: SpeakRecorderController,
  generation: number,
): Promise<void> {
  const warm = controller.warm;
  if (!warm) {
    return Promise.resolve();
  }
  return trackWarm(generation, () => warm.call(controller));
}

function warmBrowserMicrophone(generation: number): Promise<void> {
  if (peekLiveCachedStream() || !hasBrowserCaptureSupport()) {
    return Promise.resolve();
  }
  return trackWarm(generation, async () => {
    if (pendingTeardowns.size > 0) {
      await waitForPendingTeardown();
      if (!sessionActive || sessionGeneration !== generation || peekLiveCachedStream()) {
        return;
      }
    }
    await getOrStartAudioRequest(generation, true).promise;
  });
}

/**
 * Pre-warms a single untouched microphone stream for the active Speak session so the next
 * Hold to speak starts recording without getUserMedia latency. Failures are silently ignored so
 * permission errors only surface on an active hold.
 */
export function warmSpeakMicrophone(): Promise<void> {
  const controller = getController();
  sessionActive = true;
  const generation = sessionGeneration;
  return controller
    ? warmWithController(controller, generation)
    : warmBrowserMicrophone(generation);
}

function resetMicrophoneCapture(): void {
  sessionGeneration += 1;
  inFlightWarmPromise = null;
  inFlightAudioRequest = null;
  clearCachedStream();
  setAudioSessionType('playback');
}

/**
 * Marks a Speak review session active and requests `'playback'` audio routing without opening the
 * microphone, keeping example playback at full media volume until pre-warming or recording.
 */
export function activateSpeakMicrophoneSession(): void {
  sessionActive = true;
  setAudioSessionType('playback');
}

/**
 * Suspends any cached or in-flight Speak microphone capture before audio playback and restores
 * `'playback'` audio routing while keeping the Speak session active for subsequent warm-up or
 * direct recording.
 */
export function suspendSpeakMicrophoneForPlayback(): void {
  resetMicrophoneCapture();
  const controller = getController();
  if (controller?.suspend) {
    controller.suspend();
  } else {
    controller?.release?.();
  }
}

/**
 * Ends the active Speak microphone session, immediately stopping any cached tracks, invalidating
 * any in-flight warm or capture requests so late resolutions never leak tracks, and restoring
 * `'playback'` audio routing.
 */
export function releaseSpeakMicrophone(): void {
  sessionActive = false;
  resetMicrophoneCapture();
  getController()?.release?.();
}

type AudioMeter = {
  sample(): void;
  isSilent(): boolean;
  close(): void;
};

const noopMeter: AudioMeter = {
  sample() {},
  isSilent: () => false,
  close() {},
};

function frameLevels(samples: Float32Array): { peak: number; rms: number } {
  let peak = 0;
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.abs(samples[i]);
    if (value > peak) {
      peak = value;
    }
    sumSquares += value * value;
  }
  return { peak, rms: Math.sqrt(sumSquares / samples.length) };
}

function disconnectNode(node: AudioNode | null): void {
  if (!node || typeof node.disconnect !== 'function') {
    return;
  }
  try {
    node.disconnect();
  } catch {
    // Ignore disconnect errors while releasing the audio meter.
  }
}

function closeAudioContext(context: AudioContext | null): void {
  if (!context || context.state === 'closed') {
    return;
  }
  try {
    void context.close().catch(() => undefined);
  } catch {
    // Ignore close errors while releasing the audio meter.
  }
}

// Created and resumed synchronously before awaiting getUserMedia so iOS Safari keeps the user
// gesture activation needed for the AudioContext to enter the running state.
function openAudioContext(): AudioContext | null {
  if (typeof AudioContext === 'undefined') {
    return null;
  }
  let context: AudioContext | null = null;
  try {
    context = new AudioContext();
    void context.resume().catch(() => undefined);
    return context;
  } catch {
    closeAudioContext(context);
    return null;
  }
}

function resumeAudioContextIfNeeded(context: AudioContext | null): void {
  if (!context || context.state === 'running' || context.state === 'closed') {
    return;
  }
  try {
    void context.resume().catch(() => undefined);
  } catch {
    // Ignore resume errors; a still-suspended meter skips silence sampling.
  }
}

function createAudioMeter(stream: MediaStream, context: AudioContext | null): AudioMeter {
  if (!context) {
    return noopMeter;
  }
  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  try {
    const mediaSource = context.createMediaStreamSource(stream);
    source = mediaSource;
    const node = context.createAnalyser();
    analyser = node;
    node.fftSize = 2048;
    mediaSource.connect(node);

    const buffer = new Float32Array(node.fftSize);
    let sampled = false;
    let maxPeak = 0;
    let maxRms = 0;

    const sample = () => {
      // Skip sampling while the AudioContext is not running; suspended contexts return all-zero
      // buffers that would falsely register as silence.
      if (context.state !== 'running') {
        return;
      }
      node.getFloatTimeDomainData(buffer);
      const { peak, rms } = frameLevels(buffer);
      if (peak > maxPeak) {
        maxPeak = peak;
      }
      if (rms > maxRms) {
        maxRms = rms;
      }
      sampled = true;
    };

    let closed = false;
    const timer = setInterval(sample, METER_INTERVAL_MS);
    return {
      sample,
      isSilent: () => sampled && maxRms < SILENCE_RMS_THRESHOLD && maxPeak < SILENCE_PEAK_THRESHOLD,
      close() {
        if (closed) {
          return;
        }
        closed = true;
        clearInterval(timer);
        disconnectNode(source);
        disconnectNode(analyser);
        closeAudioContext(context);
      },
    };
  } catch {
    disconnectNode(source);
    disconnectNode(analyser);
    closeAudioContext(context);
    return noopMeter;
  }
}

function evaluateRecording(
  chunks: Blob[],
  mimeType: string,
  durationMs: number,
  silent: boolean,
): RecordingOutcome {
  if (durationMs < MIN_RECORD_MS) {
    return { ok: false, reason: 'too-short', message: TOO_SHORT_ERROR };
  }
  if (silent) {
    return { ok: true, kind: 'silent' };
  }
  const blob = new Blob(chunks, { type: mimeType });
  if (blob.size === 0) {
    return { ok: false, reason: 'too-short', message: TOO_SHORT_ERROR };
  }
  return {
    ok: true,
    kind: 'clip',
    clip: {
      blob,
      mimeType,
      durationSeconds: durationMs / 1000,
    },
  };
}

function stopMediaRecorder(recorder: MediaRecorder, timeoutMs?: number): Promise<void> {
  if (recorder.state === 'inactive') {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      recorder.removeEventListener('stop', done);
      recorder.removeEventListener('error', done);
    };
    const done = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve();
    };
    recorder.addEventListener('stop', done);
    recorder.addEventListener('error', done);
    if (timeoutMs !== undefined) {
      timer = setTimeout(done, timeoutMs);
    }
    try {
      recorder.stop();
    } catch (error) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error(MIC_ACCESS_ERROR));
      }
    }
  });
}

// Waits for MediaRecorder to finish stopping before releasing tracks on cancel so hardware audio
// units tear down cleanly. Calls onFinished synchronously if the recorder stops synchronously;
// otherwise tracks the async teardown with a bounded safety timeout.
function stopRecorderForCancel(
  recorder: MediaRecorder,
  onFinished: () => void,
  timeoutMs: number,
): void {
  if (recorder.state === 'inactive') {
    onFinished();
    return;
  }
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let teardown: { complete: () => void } | null = null;

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    recorder.removeEventListener('stop', done);
    recorder.removeEventListener('error', done);
  };

  const done = () => {
    if (finished) {
      return;
    }
    finished = true;
    cleanup();
    try {
      onFinished();
    } finally {
      teardown?.complete();
    }
  };

  recorder.addEventListener('stop', done);
  recorder.addEventListener('error', done);
  try {
    recorder.stop();
  } catch {
    done();
  }
  if (finished) {
    return;
  }
  teardown = createPendingTeardown();
  timer = setTimeout(done, timeoutMs);
}

function openRecorder(stream: MediaStream): {
  recorder: MediaRecorder;
  chosenMime: string;
  chunks: Blob[];
} {
  const chosenMime = pickMimeType();
  try {
    const recorder = chosenMime
      ? new MediaRecorder(stream, { mimeType: chosenMime })
      : new MediaRecorder(stream);
    const chunks: Blob[] = [];
    recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size > 0) {
        chunks.push(event.data);
      }
    });
    recorder.start();
    return { recorder, chosenMime, chunks };
  } catch {
    throw new Error(MIC_ACCESS_ERROR);
  }
}

function startMediaRecorder(
  stream: MediaStream,
  audioContext: AudioContext | null,
): ReturnType<typeof openRecorder> {
  try {
    return openRecorder(stream);
  } catch (error) {
    closeAudioContext(audioContext);
    if (!hasActiveRecorders(stream)) {
      stopTracks(stream);
    }
    throw error;
  }
}

function isCaptureCancelled(captureGeneration: number, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || sessionGeneration !== captureGeneration;
}

async function awaitAudioRequest(
  entry: InFlightAudioRequest,
  captureGeneration: number,
  signal?: AbortSignal,
): Promise<MediaStream> {
  entry.waiters += 1;
  let stream: MediaStream;
  try {
    stream = await entry.promise;
  } finally {
    entry.waiters -= 1;
  }
  if (entry.consumed) {
    if (isCaptureCancelled(captureGeneration, signal)) {
      throw new Error(MIC_ACCESS_ERROR);
    }
    return awaitAudioRequest(
      getOrStartAudioRequest(captureGeneration, false),
      captureGeneration,
      signal,
    );
  }
  if (isCaptureCancelled(captureGeneration, signal) || !isStreamLive(stream)) {
    if (entry.waiters === 0 && !hasActiveRecorders(stream)) {
      stopTracks(stream);
    }
    throw new Error(MIC_ACCESS_ERROR);
  }
  entry.consumed = true;
  return stream;
}

async function awaitOrRetryExistingRequest(
  existing: InFlightAudioRequest,
  captureGeneration: number,
  signal?: AbortSignal,
): Promise<MediaStream> {
  try {
    return await awaitAudioRequest(existing, captureGeneration, signal);
  } catch (error) {
    // A non-gesture warm can fail where a fresh request under the active user gesture succeeds.
    if (!existing.fromWarm || signal?.aborted || sessionGeneration !== captureGeneration) {
      throw error;
    }
    const warmed = takeLiveCachedStream();
    if (warmed) {
      setAudioSessionType('auto');
      return warmed;
    }
    return awaitAudioRequest(
      getOrStartAudioRequest(captureGeneration, false),
      captureGeneration,
      signal,
    );
  }
}

function acquireRecordingStream(
  captureGeneration: number,
  signal?: AbortSignal,
): Promise<MediaStream> {
  const existing =
    inFlightAudioRequest?.generation === captureGeneration ? inFlightAudioRequest : null;
  if (existing) {
    return awaitOrRetryExistingRequest(existing, captureGeneration, signal);
  }
  if (signal?.aborted || sessionGeneration !== captureGeneration) {
    return Promise.reject(new Error(MIC_ACCESS_ERROR));
  }
  return awaitAudioRequest(
    getOrStartAudioRequest(captureGeneration, false),
    captureGeneration,
    signal,
  );
}

async function obtainRecordingStream(
  captureGeneration: number,
  audioContext: AudioContext | null,
  signal?: AbortSignal,
): Promise<MediaStream> {
  const prewarmed = takeLiveCachedStream();
  if (prewarmed) {
    setAudioSessionType('auto');
    return prewarmed;
  }
  try {
    return await acquireRecordingStream(captureGeneration, signal);
  } catch (error) {
    closeAudioContext(audioContext);
    throw error;
  }
}

type RecordingSession = {
  stream: MediaStream;
  recorder: MediaRecorder;
  chosenMime: string;
  chunks: Blob[];
  meter: AudioMeter;
  captureGeneration: number;
  onAutoStop: (outcome: RecordingOutcome) => void;
};

function createActiveRecording(session: RecordingSession): ActiveRecording {
  const { stream, recorder, chosenMime, chunks, meter, captureGeneration, onAutoStop } = session;
  const startedAt = Date.now();
  let stopPromise: Promise<RecordingOutcome> | null = null;
  let cancelled = false;
  let streamReleased = false;

  const releaseStreamOnce = () => {
    if (streamReleased) {
      return;
    }
    streamReleased = true;
    unretainRecorderStream(stream);
    if (!hasActiveRecorders(stream)) {
      stopTracks(stream);
    }
    restorePlaybackIfIdle(captureGeneration);
  };

  const finish = (autoStopped: boolean): Promise<RecordingOutcome> => {
    if (stopPromise) {
      return stopPromise;
    }
    if (cancelled) {
      return Promise.resolve({ ok: false, reason: 'too-short', message: TOO_SHORT_ERROR });
    }
    clearTimeout(maxTimer);
    const durationMs = autoStopped ? MAX_RECORD_MS : Date.now() - startedAt;

    // Sample and close the meter synchronously before any await so callers inside a
    // pointerup/keyup gesture can unlock speech playback without corrupting the last sample.
    let silent = false;
    try {
      if (!autoStopped) {
        meter.sample();
        silent = meter.isSilent();
      }
    } finally {
      meter.close();
    }

    const teardown = createPendingTeardown();
    stopPromise = (async () => {
      try {
        if (autoStopped) {
          await stopMediaRecorder(recorder, CANCEL_STOP_TIMEOUT_MS).catch(() => undefined);
          return { ok: false, reason: 'timeout', message: TIMEOUT_ERROR };
        }
        await stopMediaRecorder(recorder);
        const mimeType = recorder.mimeType || chosenMime || chunks[0]?.type || 'audio/webm';
        return evaluateRecording(chunks, mimeType, durationMs, silent);
      } finally {
        releaseStreamOnce();
        teardown.complete();
      }
    })();
    return stopPromise;
  };

  const maxTimer = setTimeout(() => {
    if (cancelled) {
      return;
    }
    void finish(true)
      .then((outcome) => {
        if (!cancelled) {
          onAutoStop(outcome);
        }
      })
      .catch(() => {
        if (!cancelled) {
          onAutoStop({ ok: false, reason: 'mic', message: MIC_ACCESS_ERROR });
        }
      });
  }, MAX_RECORD_MS);

  return {
    stop: () => finish(false),
    cancel() {
      if (cancelled) {
        return;
      }
      cancelled = true;
      clearTimeout(maxTimer);
      meter.close();
      if (stopPromise) {
        return;
      }
      stopRecorderForCancel(recorder, releaseStreamOnce, CANCEL_STOP_TIMEOUT_MS);
    },
  };
}

async function obtainValidatedStream(
  captureGeneration: number,
  audioContext: AudioContext | null,
  signal?: AbortSignal,
): Promise<MediaStream> {
  if (pendingTeardowns.size > 0) {
    await waitForPendingTeardown();
    if (isCaptureCancelled(captureGeneration, signal)) {
      closeAudioContext(audioContext);
      throw new Error(MIC_ACCESS_ERROR);
    }
    setAudioSessionType('auto');
  }
  const stream = await obtainRecordingStream(captureGeneration, audioContext, signal);
  if (isCaptureCancelled(captureGeneration, signal)) {
    closeAudioContext(audioContext);
    if (!hasActiveRecorders(stream)) {
      stopTracks(stream);
    }
    throw new Error(MIC_ACCESS_ERROR);
  }
  return stream;
}

async function startBrowserRecording(
  onAutoStop: (outcome: RecordingOutcome) => void,
  signal?: AbortSignal,
): Promise<ActiveRecording> {
  if (signal?.aborted || !hasBrowserCaptureSupport()) {
    throw new Error(MIC_ACCESS_ERROR);
  }
  const captureGeneration = sessionGeneration;
  activeCaptureCount += 1;
  let started = false;
  try {
    setAudioSessionType('auto');
    const audioContext = openAudioContext();
    const stream = await obtainValidatedStream(captureGeneration, audioContext, signal);
    resumeAudioContextIfNeeded(audioContext);
    const recording = startMediaRecorder(stream, audioContext);
    retainRecorderStream(stream);
    const meter = createAudioMeter(stream, audioContext);
    started = true;
    return createActiveRecording({
      stream,
      recorder: recording.recorder,
      chosenMime: recording.chosenMime,
      chunks: recording.chunks,
      meter,
      captureGeneration,
      onAutoStop,
    });
  } finally {
    activeCaptureCount -= 1;
    if (!started) {
      restorePlaybackIfIdle(captureGeneration);
    }
  }
}

/** Starts a Speak recording, delegating to the test controller when one is installed. */
export function startSpeakRecording(
  onAutoStop: (outcome: RecordingOutcome) => void,
  signal?: AbortSignal,
): Promise<ActiveRecording> {
  const controller = getController();
  return controller
    ? controller.start(onAutoStop, signal)
    : startBrowserRecording(onAutoStop, signal);
}
