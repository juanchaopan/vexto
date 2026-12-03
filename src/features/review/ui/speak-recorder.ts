'use client';

// Browser audio capture and local prechecks for Speak review (.docs/design/rules.md, Speak, and
// .docs/design/screens.md, Speak): records natively with MediaRecorder without transcoding,
// monitors peak and RMS levels with AudioContext + AnalyserNode, enforces the 10-second maximum
// and 250-millisecond minimum, rejects silent clips locally, and keeps audio only in memory.
// Automated tests can supply a deterministic controller via `globalThis.__vextoSpeakRecorder`.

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
    stopTracks(stream);
    throw new Error(MIC_ACCESS_ERROR);
  }
}

async function startBrowserRecording(
  onAutoStop: (outcome: RecordingOutcome) => void,
): Promise<ActiveRecording> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices?.getUserMedia ||
    typeof MediaRecorder === 'undefined'
  ) {
    throw new Error(MIC_ACCESS_ERROR);
  }
  const audioContext = openAudioContext();
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    closeAudioContext(audioContext);
    throw new Error(MIC_ACCESS_ERROR);
  }
  let recording: ReturnType<typeof openRecorder>;
  try {
    recording = openRecorder(stream);
  } catch (error) {
    closeAudioContext(audioContext);
    throw error;
  }
  const { recorder, chosenMime, chunks } = recording;
  const meter = createAudioMeter(stream, audioContext);
  const startedAt = Date.now();
  let stopPromise: Promise<RecordingOutcome> | null = null;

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
        stopTracks(stream);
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
        // Stopping a failing recorder during cancel still releases the meter and microphone tracks.
      } finally {
        try {
          meter.close();
        } finally {
          stopTracks(stream);
        }
      }
    },
  };
}

/** Starts a Speak recording, delegating to the test controller when one is installed. */
export function startSpeakRecording(
  onAutoStop: (outcome: RecordingOutcome) => void,
): Promise<ActiveRecording> {
  const controller = (globalThis as SpeakRecorderWindow).__vextoSpeakRecorder;
  return controller ? controller.start(onAutoStop) : startBrowserRecording(onAutoStop);
}
