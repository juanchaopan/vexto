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
export const STOP_TIMEOUT_MS = 1_000;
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
let activeRecorderCount = 0;
const pendingTeardowns = new Set<Promise<void>>();
const activeRecordingForceReleases = new Set<() => void>();

function isMicrophoneBusy(): boolean {
  return (
    activeCaptureCount > 0 ||
    activeRecorderCount > 0 ||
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
  for (const forceRelease of [...activeRecordingForceReleases]) {
    forceRelease();
  }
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
      try {
        node.getFloatTimeDomainData(buffer);
      } catch {
        return;
      }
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

type StopResult = 'stopped' | 'error' | 'timeout' | 'aborted';

type StopRecorderHandle = {
  finishedSynchronously: boolean;
  abort: () => void;
};

// Stops a MediaRecorder and invokes onDone once with the stop outcome. Returns whether it
// finished synchronously and an abort callback that immediately settles an in-flight stop.
function stopRecorder(
  recorder: MediaRecorder,
  onDone: (result: StopResult) => void,
  timeoutMs: number,
): StopRecorderHandle {
  if (recorder.state === 'inactive') {
    onDone('stopped');
    return { finishedSynchronously: true, abort: () => {} };
  }
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    recorder.removeEventListener('stop', onStop);
    recorder.removeEventListener('error', onError);
  };

  const settle = (result: StopResult) => {
    if (settled) {
      return;
    }
    settled = true;
    cleanup();
    onDone(result);
  };

  const onStop = () => settle('stopped');
  const onError = () => settle('error');

  recorder.addEventListener('stop', onStop);
  recorder.addEventListener('error', onError);
  try {
    recorder.stop();
  } catch {
    settle('error');
  }
  if (settled) {
    return { finishedSynchronously: true, abort: () => {} };
  }
  timer = setTimeout(() => settle('timeout'), timeoutMs);
  return {
    finishedSynchronously: false,
    abort: () => settle('aborted'),
  };
}

function stopRecorderQuietly(recorder: MediaRecorder): void {
  if (recorder.state !== 'inactive') {
    try {
      recorder.stop();
    } catch {
      // Ignore secondary stop errors while force-releasing or recovering from a recorder failure.
    }
  }
}

function stopMediaRecorder(
  recorder: MediaRecorder,
  hasFailed: () => boolean,
  timeoutMs: number,
): { promise: Promise<void>; abort: () => void } {
  if (hasFailed()) {
    stopRecorderQuietly(recorder);
    return {
      promise: Promise.reject(new Error(MIC_ACCESS_ERROR)),
      abort: () => {},
    };
  }
  let abortStop = () => {};
  const promise = new Promise<void>((resolve, reject) => {
    const handle = stopRecorder(
      recorder,
      (result) => {
        if (result === 'stopped' && !hasFailed()) {
          resolve();
        } else {
          reject(new Error(MIC_ACCESS_ERROR));
        }
      },
      timeoutMs,
    );
    abortStop = handle.abort;
  });
  return { promise, abort: abortStop };
}

// Waits for MediaRecorder to finish stopping before releasing tracks on cancel so hardware audio
// units tear down cleanly. Calls onFinished synchronously if the recorder stops synchronously;
// otherwise tracks the async teardown with a bounded safety timeout and returns an abort handle.
function stopRecorderForCancel(
  recorder: MediaRecorder,
  onFinished: () => void,
  timeoutMs: number,
): { abort: () => void; teardown: { complete: () => void } | null } {
  let teardown: { complete: () => void } | null = null;
  const handle = stopRecorder(
    recorder,
    () => {
      try {
        onFinished();
      } finally {
        teardown?.complete();
      }
    },
    timeoutMs,
  );
  if (!handle.finishedSynchronously) {
    teardown = createPendingTeardown();
  }
  return { abort: handle.abort, teardown };
}

function openRecorder(stream: MediaStream): {
  recorder: MediaRecorder;
  chosenMime: string;
  chunks: Blob[];
  hasFailed: () => boolean;
  cleanup: () => void;
} {
  const chosenMime = pickMimeType();
  try {
    const recorder = chosenMime
      ? new MediaRecorder(stream, { mimeType: chosenMime })
      : new MediaRecorder(stream);
    const chunks: Blob[] = [];
    let failed = false;
    const onDataAvailable = (event: BlobEvent) => {
      if (event.data.size > 0) {
        chunks.push(event.data);
      }
    };
    const onError = () => {
      failed = true;
    };
    recorder.addEventListener('dataavailable', onDataAvailable);
    recorder.addEventListener('error', onError);
    recorder.start();
    return {
      recorder,
      chosenMime,
      chunks,
      hasFailed: () => failed,
      cleanup: () => {
        recorder.removeEventListener('dataavailable', onDataAvailable);
        recorder.removeEventListener('error', onError);
      },
    };
  } catch {
    throw new Error(MIC_ACCESS_ERROR);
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
    if (entry.waiters === 0) {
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
    if (!existing.fromWarm || existing.consumed || isCaptureCancelled(captureGeneration, signal)) {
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
  if (isCaptureCancelled(captureGeneration, signal)) {
    return Promise.reject(new Error(MIC_ACCESS_ERROR));
  }
  return awaitAudioRequest(
    getOrStartAudioRequest(captureGeneration, false),
    captureGeneration,
    signal,
  );
}

type RecordingSession = {
  stream: MediaStream;
  recorder: MediaRecorder;
  chosenMime: string;
  chunks: Blob[];
  hasFailed: () => boolean;
  cleanupRecorder: () => void;
  meter: AudioMeter;
  captureGeneration: number;
  onAutoStop: (outcome: RecordingOutcome) => void;
};

// Samples and closes the meter synchronously before any await so callers inside a
// pointerup/keyup gesture can unlock speech playback without corrupting the last sample.
function sampleAndCloseMeter(meter: AudioMeter, autoStopped: boolean): boolean {
  let silent = false;
  try {
    if (!autoStopped) {
      meter.sample();
      silent = meter.isSilent();
    }
  } finally {
    meter.close();
  }
  return silent;
}

async function finalizeRecordingOutcome(
  session: Pick<RecordingSession, 'recorder' | 'chosenMime' | 'chunks'>,
  stopPromise: Promise<void>,
  durationMs: number,
  silent: boolean,
  autoStopped: boolean,
  onSettled: () => void,
): Promise<RecordingOutcome> {
  try {
    if (autoStopped) {
      await stopPromise.catch(() => undefined);
      return { ok: false, reason: 'timeout', message: TIMEOUT_ERROR };
    }
    try {
      await stopPromise;
    } catch {
      return { ok: false, reason: 'mic', message: MIC_ACCESS_ERROR };
    }
    const mimeType =
      session.recorder.mimeType || session.chosenMime || session.chunks[0]?.type || 'audio/webm';
    return evaluateRecording(session.chunks, mimeType, durationMs, silent);
  } finally {
    onSettled();
  }
}

function scheduleAutoStop(
  isCancelled: () => boolean,
  finishAuto: () => Promise<RecordingOutcome>,
  onAutoStop: (outcome: RecordingOutcome) => void,
): ReturnType<typeof setTimeout> {
  return setTimeout(() => {
    if (isCancelled()) {
      return;
    }
    void finishAuto()
      .then((outcome) => {
        if (!isCancelled()) {
          onAutoStop(outcome);
        }
      })
      .catch(() => {
        if (!isCancelled()) {
          onAutoStop({ ok: false, reason: 'mic', message: MIC_ACCESS_ERROR });
        }
      });
  }, MAX_RECORD_MS);
}

type PendingStopState = {
  teardown: { complete: () => void } | null;
  abort: (() => void) | null;
};

function startCancelTeardown(
  recorder: MediaRecorder,
  pending: PendingStopState,
  releaseStreamOnce: () => void,
): void {
  const cancelHandle = stopRecorderForCancel(
    recorder,
    () => {
      pending.abort = null;
      pending.teardown = null;
      releaseStreamOnce();
    },
    CANCEL_STOP_TIMEOUT_MS,
  );
  if (cancelHandle.teardown) {
    pending.abort = cancelHandle.abort;
    pending.teardown = cancelHandle.teardown;
  }
}

function createActiveRecording(session: RecordingSession): ActiveRecording {
  const { stream, recorder, hasFailed, cleanupRecorder, meter, captureGeneration, onAutoStop } =
    session;
  const startedAt = Date.now();
  let stopPromise: Promise<RecordingOutcome> | null = null;
  let cancelled = false;
  let streamReleased = false;
  const pending: PendingStopState = { teardown: null, abort: null };

  const releaseStreamOnce = () => {
    if (streamReleased) {
      return;
    }
    streamReleased = true;
    activeRecordingForceReleases.delete(forceRelease);
    cleanupRecorder();
    activeRecorderCount -= 1;
    stopTracks(stream);
    restorePlaybackIfIdle(captureGeneration);
  };

  const forceRelease = () => {
    cancelled = true;
    clearTimeout(maxTimer);
    meter.close();
    const abort = pending.abort;
    pending.abort = null;
    if (abort) {
      abort();
    } else {
      stopRecorderQuietly(recorder);
    }
    releaseStreamOnce();
    pending.teardown?.complete();
    pending.teardown = null;
  };

  activeRecordingForceReleases.add(forceRelease);

  const finish = (autoStopped: boolean): Promise<RecordingOutcome> => {
    if (stopPromise) {
      return stopPromise;
    }
    if (cancelled) {
      return Promise.resolve({ ok: false, reason: 'too-short', message: TOO_SHORT_ERROR });
    }
    clearTimeout(maxTimer);
    const durationMs = autoStopped ? MAX_RECORD_MS : Date.now() - startedAt;
    const silent = sampleAndCloseMeter(meter, autoStopped);
    const teardown = createPendingTeardown();
    pending.teardown = teardown;
    const stopHandle = stopMediaRecorder(
      recorder,
      hasFailed,
      autoStopped ? CANCEL_STOP_TIMEOUT_MS : STOP_TIMEOUT_MS,
    );
    pending.abort = stopHandle.abort;

    stopPromise = finalizeRecordingOutcome(
      session,
      stopHandle.promise,
      durationMs,
      silent,
      autoStopped,
      () => {
        pending.abort = null;
        releaseStreamOnce();
        teardown.complete();
        if (pending.teardown === teardown) {
          pending.teardown = null;
        }
      },
    );
    return stopPromise;
  };

  const maxTimer = scheduleAutoStop(
    () => cancelled,
    () => finish(true),
    onAutoStop,
  );

  return {
    stop: () => finish(false),
    cancel() {
      if (cancelled) {
        return;
      }
      if (stopPromise) {
        forceRelease();
        return;
      }
      cancelled = true;
      clearTimeout(maxTimer);
      meter.close();
      startCancelTeardown(recorder, pending, releaseStreamOnce);
    },
  };
}

async function obtainValidatedStream(
  captureGeneration: number,
  signal?: AbortSignal,
): Promise<MediaStream> {
  if (pendingTeardowns.size > 0) {
    await waitForPendingTeardown();
    if (isCaptureCancelled(captureGeneration, signal)) {
      throw new Error(MIC_ACCESS_ERROR);
    }
    setAudioSessionType('auto');
  }
  const prewarmed = takeLiveCachedStream();
  if (prewarmed) {
    return prewarmed;
  }
  return acquireRecordingStream(captureGeneration, signal);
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
  let audioContext: AudioContext | null = null;
  let stream: MediaStream | null = null;
  let started = false;
  try {
    setAudioSessionType('auto');
    audioContext = openAudioContext();
    stream = await obtainValidatedStream(captureGeneration, signal);
    if (isCaptureCancelled(captureGeneration, signal)) {
      throw new Error(MIC_ACCESS_ERROR);
    }
    resumeAudioContextIfNeeded(audioContext);
    const recording = openRecorder(stream);
    const meter = createAudioMeter(stream, audioContext);
    activeRecorderCount += 1;
    started = true;
    return createActiveRecording({
      stream,
      recorder: recording.recorder,
      chosenMime: recording.chosenMime,
      chunks: recording.chunks,
      hasFailed: recording.hasFailed,
      cleanupRecorder: recording.cleanup,
      meter,
      captureGeneration,
      onAutoStop,
    });
  } finally {
    activeCaptureCount -= 1;
    if (!started) {
      closeAudioContext(audioContext);
      if (stream) {
        stopTracks(stream);
      }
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
