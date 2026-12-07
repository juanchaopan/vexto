'use client';

// Browser audio capture, session-scoped microphone pre-warming, and local prechecks for Speak
// review (.docs/design/rules.md, Speak, and .docs/design/screens.md, Speak): records natively with
// MediaRecorder without transcoding, reuses a warmed MediaStream across recordings within an active
// Speak session, monitors peak and RMS levels with AudioContext + AnalyserNode, enforces the
// 10-second maximum and 250-millisecond minimum, rejects silent clips locally, and keeps audio
// only in memory. Automated tests can supply a deterministic controller via
// `globalThis.__vextoSpeakRecorder`.

export const MAX_RECORD_MS = 10_000;
export const MIN_RECORD_MS = 250;
export const SILENCE_RMS_THRESHOLD = 0.004;
export const SILENCE_PEAK_THRESHOLD = 0.02;

export const MIC_ACCESS_ERROR = 'Microphone access is needed for Speak review.';
export const TOO_SHORT_ERROR = 'Recording was too short. Hold and try again.';
export const NO_SPEECH_ERROR = 'No speech detected. Try again.';

const METER_INTERVAL_MS = 50;
const PREFERRED_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'] as const;

export type RecordedClip = {
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
  objectUrl: string;
};

export type RecordingOutcome = { ok: true; clip: RecordedClip } | { ok: false; message: string };

export type ActiveRecording = {
  stop(): Promise<RecordingOutcome>;
  cancel(): void;
};

export type SpeakRecorderController = {
  warm?(): Promise<void>;
  release?(): void;
  start(onAutoStop: (outcome: RecordingOutcome) => void): Promise<ActiveRecording>;
};

export type SpeakRecorderWindow = typeof globalThis & {
  __vextoSpeakRecorder?: SpeakRecorderController;
};

/** Releases the in-memory object URL of a recorded clip when it is replaced or discarded. */
export function revokeClip(clip: RecordedClip | null): void {
  if (clip?.objectUrl && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(clip.objectUrl);
  }
}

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
  return tracks.length > 0 && tracks.every((track) => track.readyState !== 'ended');
}

function requestAudioStream(): Promise<MediaStream> {
  try {
    return navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    return Promise.reject(error);
  }
}

// Session-scoped microphone state shared across Speak recordings until the user leaves or hides
// the Speak screen. A monotonic generation prevents late getUserMedia resolutions from leaking
// tracks or mutating warming state after releaseSpeakMicrophone().
let sessionActive = false;
let sessionGeneration = 0;
let cachedStream: MediaStream | null = null;
let cachedStreamCleanup: (() => void) | null = null;
let warming = false;
let inFlightWarmPromise: Promise<void> | null = null;
let inFlightWarmStreamPromise: Promise<MediaStream | null> | null = null;
const warmingListeners = new Set<() => void>();

function setWarming(next: boolean): void {
  if (warming === next) {
    return;
  }
  warming = next;
  for (const listener of warmingListeners) {
    listener();
  }
}

function detachCachedStreamListeners(): void {
  cachedStreamCleanup?.();
  cachedStreamCleanup = null;
}

function clearCachedStream(shouldStopTracks: boolean): void {
  const stream = cachedStream;
  cachedStream = null;
  detachCachedStreamListeners();
  if (stream && shouldStopTracks) {
    stopTracks(stream);
  }
}

function setCachedStream(stream: MediaStream): void {
  if (cachedStream === stream) {
    return;
  }
  clearCachedStream(true);
  cachedStream = stream;
  const onEnded = () => {
    if (cachedStream === stream) {
      clearCachedStream(true);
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

function getLiveCachedStream(): MediaStream | null {
  if (!cachedStream) {
    return null;
  }
  if (!isStreamLive(cachedStream)) {
    clearCachedStream(true);
    return null;
  }
  return cachedStream;
}

function discardStream(stream: MediaStream): void {
  if (cachedStream === stream) {
    clearCachedStream(true);
    return;
  }
  stopTracks(stream);
}

function releaseRecordingStream(stream: MediaStream): void {
  if (sessionActive && cachedStream === stream) {
    return;
  }
  stopTracks(stream);
}

function isCaptureInvalidated(captureGeneration: number, wasSessionActive: boolean): boolean {
  return sessionGeneration !== captureGeneration || (wasSessionActive && !sessionActive);
}

/** Reports whether a session microphone pre-warm is currently in progress. */
export function isSpeakMicrophoneWarming(): boolean {
  return warming;
}

/** Subscribes to changes in `isSpeakMicrophoneWarming()` for React external store consumers. */
export function subscribeSpeakMicrophoneWarming(listener: () => void): () => void {
  warmingListeners.add(listener);
  return () => {
    warmingListeners.delete(listener);
  };
}

/** Reports whether a live pre-warmed microphone stream is currently cached for the active session. */
export function hasWarmSpeakMicrophone(): boolean {
  return sessionActive && cachedStream !== null && isStreamLive(cachedStream);
}

function adoptWarmStream(stream: MediaStream, generation: number): MediaStream | null {
  if (!sessionActive || sessionGeneration !== generation || !isStreamLive(stream)) {
    stopTracks(stream);
    return null;
  }
  const existing = getLiveCachedStream();
  if (existing) {
    stopTracks(stream);
    return existing;
  }
  setCachedStream(stream);
  return stream;
}

function warmWithController(
  controller: SpeakRecorderController,
  generation: number,
): Promise<void> {
  if (!controller.warm) {
    return Promise.resolve();
  }
  if (inFlightWarmPromise) {
    return inFlightWarmPromise;
  }
  setWarming(true);
  let rawWarm: Promise<void>;
  try {
    rawWarm = Promise.resolve(controller.warm());
  } catch (error) {
    rawWarm = Promise.reject(error);
  }
  const warmPromise = rawWarm
    .catch(() => undefined)
    .finally(() => {
      if (inFlightWarmPromise === warmPromise) {
        inFlightWarmPromise = null;
      }
      if (sessionGeneration === generation) {
        setWarming(false);
      }
    });
  if (sessionActive && sessionGeneration === generation) {
    inFlightWarmPromise = warmPromise;
  }
  return warmPromise;
}

function warmBrowserMicrophone(generation: number): Promise<void> {
  if (getLiveCachedStream()) {
    return Promise.resolve();
  }
  if (inFlightWarmPromise) {
    return inFlightWarmPromise;
  }
  if (!hasBrowserCaptureSupport()) {
    return Promise.resolve();
  }

  setWarming(true);
  const streamPromise: Promise<MediaStream | null> = requestAudioStream()
    .then((stream) => adoptWarmStream(stream, generation))
    .catch(() => null);

  const warmPromise = streamPromise
    .then(() => undefined)
    .finally(() => {
      if (inFlightWarmStreamPromise === streamPromise) {
        inFlightWarmStreamPromise = null;
      }
      if (inFlightWarmPromise === warmPromise) {
        inFlightWarmPromise = null;
      }
      if (sessionGeneration === generation) {
        setWarming(false);
      }
    });

  if (sessionActive && sessionGeneration === generation) {
    inFlightWarmStreamPromise = streamPromise;
    inFlightWarmPromise = warmPromise;
  }
  return warmPromise;
}

/**
 * Starts or reuses a session-scoped microphone stream so pressing Hold to speak begins recording
 * immediately. Failures are silently ignored so permission errors only surface on an active hold.
 */
export function warmSpeakMicrophone(): Promise<void> {
  const controller = getController();
  sessionActive = true;
  const generation = sessionGeneration;
  return controller
    ? warmWithController(controller, generation)
    : warmBrowserMicrophone(generation);
}

/**
 * Ends the active Speak microphone session, immediately stopping any cached tracks and invalidating
 * any in-flight warm or capture requests so late resolutions never leak tracks.
 */
export function releaseSpeakMicrophone(): void {
  sessionActive = false;
  sessionGeneration += 1;
  inFlightWarmPromise = null;
  inFlightWarmStreamPromise = null;
  clearCachedStream(true);
  setWarming(false);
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

function createAudioMeter(stream: MediaStream, context: AudioContext | null): AudioMeter {
  if (!context) {
    return noopMeter;
  }
  try {
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);

    const buffer = new Float32Array(analyser.fftSize);
    let sampled = false;
    let maxPeak = 0;
    let maxRms = 0;

    const sample = () => {
      // Skip sampling while the AudioContext is not running; suspended contexts return all-zero
      // buffers that would falsely register as silence.
      if (context.state !== 'running') {
        return;
      }
      analyser.getFloatTimeDomainData(buffer);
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
        closeAudioContext(context);
      },
    };
  } catch {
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
    return { ok: false, message: TOO_SHORT_ERROR };
  }
  if (silent) {
    return { ok: false, message: NO_SPEECH_ERROR };
  }
  const blob = new Blob(chunks, { type: mimeType });
  if (blob.size === 0) {
    return { ok: false, message: TOO_SHORT_ERROR };
  }
  return {
    ok: true,
    clip: {
      blob,
      mimeType,
      durationSeconds: durationMs / 1000,
      objectUrl: URL.createObjectURL(blob),
    },
  };
}

function stopMediaRecorder(recorder: MediaRecorder): Promise<void> {
  if (recorder.state === 'inactive') {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      recorder.removeEventListener('stop', done);
      recorder.removeEventListener('error', done);
    };
    const done = () => {
      cleanup();
      resolve();
    };
    recorder.addEventListener('stop', done);
    recorder.addEventListener('error', done);
    try {
      recorder.stop();
    } catch (error) {
      cleanup();
      reject(error instanceof Error ? error : new Error(MIC_ACCESS_ERROR));
    }
  });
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

function getInFlightWarmPromise(captureGeneration: number): Promise<MediaStream | null> | null {
  if (!inFlightWarmStreamPromise || !sessionActive || sessionGeneration !== captureGeneration) {
    return null;
  }
  return inFlightWarmStreamPromise;
}

async function resolveWarmStream(
  pendingWarm: Promise<MediaStream | null>,
  captureGeneration: number,
  wasSessionActive: boolean,
): Promise<MediaStream | null> {
  const warmed = await pendingWarm;
  if (isCaptureInvalidated(captureGeneration, wasSessionActive)) {
    throw new Error(MIC_ACCESS_ERROR);
  }
  return warmed && isStreamLive(warmed) ? warmed : getLiveCachedStream();
}

function adoptCapturedStream(
  fetched: MediaStream,
  captureGeneration: number,
  wasSessionActive: boolean,
): MediaStream {
  if (isCaptureInvalidated(captureGeneration, wasSessionActive) || !isStreamLive(fetched)) {
    stopTracks(fetched);
    throw new Error(MIC_ACCESS_ERROR);
  }
  if (sessionActive && sessionGeneration === captureGeneration) {
    const existing = getLiveCachedStream();
    if (existing) {
      stopTracks(fetched);
      return existing;
    }
    setCachedStream(fetched);
  }
  return fetched;
}

async function acquireRecordingStream(
  captureGeneration: number,
  wasSessionActive: boolean,
): Promise<MediaStream> {
  const pendingWarm = getInFlightWarmPromise(captureGeneration);
  if (pendingWarm) {
    const warmed = await resolveWarmStream(pendingWarm, captureGeneration, wasSessionActive);
    if (warmed) {
      return warmed;
    }
  }
  let fetched: MediaStream;
  try {
    fetched = await requestAudioStream();
  } catch {
    throw new Error(MIC_ACCESS_ERROR);
  }
  return adoptCapturedStream(fetched, captureGeneration, wasSessionActive);
}

async function startBrowserRecording(
  onAutoStop: (outcome: RecordingOutcome) => void,
): Promise<ActiveRecording> {
  if (!hasBrowserCaptureSupport()) {
    throw new Error(MIC_ACCESS_ERROR);
  }
  const audioContext = openAudioContext();
  const captureGeneration = sessionGeneration;
  const wasSessionActive = sessionActive;
  const existing = getLiveCachedStream();
  let stream: MediaStream;
  if (existing) {
    stream = existing;
  } else {
    try {
      stream = await acquireRecordingStream(captureGeneration, wasSessionActive);
    } catch (error) {
      closeAudioContext(audioContext);
      throw error;
    }
  }
  let recording: ReturnType<typeof openRecorder>;
  try {
    recording = openRecorder(stream);
  } catch (error) {
    closeAudioContext(audioContext);
    discardStream(stream);
    throw error;
  }
  const { recorder, chosenMime, chunks } = recording;
  const meter = createAudioMeter(stream, audioContext);
  const startedAt = Date.now();
  let stopPromise: Promise<RecordingOutcome> | null = null;
  let streamReleased = false;

  const releaseStreamOnce = () => {
    if (streamReleased) {
      return;
    }
    streamReleased = true;
    releaseRecordingStream(stream);
  };

  const finish = (autoStopped: boolean): Promise<RecordingOutcome> => {
    if (stopPromise) {
      return stopPromise;
    }
    clearTimeout(maxTimer);
    const durationMs = autoStopped ? MAX_RECORD_MS : Date.now() - startedAt;
    stopPromise = (async () => {
      let silent = false;
      try {
        try {
          meter.sample();
          silent = meter.isSilent();
        } finally {
          meter.close();
        }
        await stopMediaRecorder(recorder);
        const mimeType = recorder.mimeType || chosenMime || chunks[0]?.type || 'audio/webm';
        return evaluateRecording(chunks, mimeType, durationMs, silent);
      } finally {
        releaseStreamOnce();
      }
    })();
    return stopPromise;
  };

  const maxTimer = setTimeout(() => {
    void finish(true)
      .then(onAutoStop)
      .catch(() => onAutoStop({ ok: false, message: MIC_ACCESS_ERROR }));
  }, MAX_RECORD_MS);

  return {
    stop: () => finish(false),
    cancel() {
      clearTimeout(maxTimer);
      try {
        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
      } catch {
        // Stopping a failing recorder during cancel still releases the meter and stream ownership.
      } finally {
        try {
          meter.close();
        } finally {
          releaseStreamOnce();
        }
      }
    },
  };
}

/** Starts a Speak recording, delegating to the test controller when one is installed. */
export function startSpeakRecording(
  onAutoStop: (outcome: RecordingOutcome) => void,
): Promise<ActiveRecording> {
  const controller = getController();
  return controller ? controller.start(onAutoStop) : startBrowserRecording(onAutoStop);
}
