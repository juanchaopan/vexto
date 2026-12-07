import { expect, type Locator, type Page } from '@playwright/test';
import type {
  ActiveRecording,
  RecordingOutcome,
  SpeakRecorderController,
  SpeakRecorderWindow,
} from '../../src/features/review/ui/speak-recorder.ts';

// Deterministic Speak recorder controller for end-to-end tests: installs a queue of scripted
// recordings or microphone errors on `globalThis.__vextoSpeakRecorder` so tests drive Speak
// review without browser microphone hardware.

export type ScriptedSpeakStep =
  | {
      kind: 'clip';
      payload: string;
      durationSeconds?: number;
      mimeType?: string;
      deferStart?: boolean;
    }
  | { kind: 'error'; message: string; deferStart?: boolean };

export type SpeakPointerPoint = {
  clientX: number;
  clientY: number;
};

type SpeakRecorderTestWindow = SpeakRecorderWindow & {
  __vextoPendingSpeakStarts?: Array<() => void>;
};

const POINTER_HOLD = { button: 0, pointerId: 1, isPrimary: true };
// 40px clears the 12px drag-out cancel tolerance with room for subpixel layout differences.
const CANCEL_OUTSIDE_OFFSET_PX = 40;

/** Installs a scripted queue of Speak recordings on the current page window. */
export async function installSpeakRecorder(
  page: Page,
  steps: readonly ScriptedSpeakStep[],
): Promise<void> {
  await page.evaluate((queue) => {
    const scope = globalThis as SpeakRecorderTestWindow;
    const pendingStarts: Array<() => void> = [];
    scope.__vextoPendingSpeakStarts = pendingStarts;
    let index = 0;

    const createStepResult = (
      step: ScriptedSpeakStep | undefined,
    ): { ok: true; active: ActiveRecording } | { ok: false; error: Error } => {
      if (!step || step.kind === 'error') {
        return {
          ok: false,
          error: new Error(step?.message ?? 'Microphone access is needed for Speak review.'),
        };
      }
      const mimeType = step.mimeType ?? 'audio/webm';
      const durationSeconds = step.durationSeconds ?? 1.8;
      const payload = step.payload;
      const active: ActiveRecording = {
        stop(): Promise<RecordingOutcome> {
          const blob = new Blob([payload], { type: mimeType });
          return Promise.resolve({
            ok: true,
            clip: {
              blob,
              mimeType,
              durationSeconds,
              objectUrl: URL.createObjectURL(blob),
            },
          });
        },
        cancel() {},
      };
      return { ok: true, active };
    };

    const controller: SpeakRecorderController = {
      start() {
        const step = queue[Math.min(index, queue.length - 1)];
        index += 1;
        const result = createStepResult(step);
        if (step?.deferStart) {
          return new Promise<ActiveRecording>((resolve, reject) => {
            pendingStarts.push(() => {
              if (result.ok) {
                resolve(result.active);
              } else {
                reject(result.error);
              }
            });
          });
        }
        return result.ok ? Promise.resolve(result.active) : Promise.reject(result.error);
      },
    };
    scope.__vextoSpeakRecorder = controller;
  }, steps);
}

/** Resolves the oldest deferred Speak recorder `start()` call on the page. */
export async function resolvePendingSpeakStart(page: Page): Promise<void> {
  await page.evaluate(() => {
    const scope = globalThis as SpeakRecorderTestWindow;
    const resolve = scope.__vextoPendingSpeakStarts?.shift();
    if (!resolve) {
      throw new Error('No deferred Speak recording start is pending.');
    }
    resolve();
  });
}

async function buttonCenter(button: Locator): Promise<SpeakPointerPoint | null> {
  const box = await button.boundingBox();
  if (!box) {
    return null;
  }
  return { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
}

async function pointOutsideButton(button: Locator): Promise<SpeakPointerPoint> {
  const box = await button.boundingBox();
  if (!box) {
    throw new Error('Speak hold button has no bounding box.');
  }
  const clientX = box.x + box.width / 2;
  const clientY =
    box.y >= CANCEL_OUTSIDE_OFFSET_PX
      ? box.y - CANCEL_OUTSIDE_OFFSET_PX
      : box.y + box.height + CANCEL_OUTSIDE_OFFSET_PX;
  return { clientX, clientY };
}

/** The hold-to-speak button on the active Speak question screen. */
export function speakHoldButton(container: Locator): Locator {
  return container.getByRole('button', {
    name: /Hold to speak|Hold to re-record|Starting…|Recording…|Release to cancel/,
  });
}

/** Presses the hold-to-speak button at its center coordinates once enabled. */
export async function pressSpeakHold(container: Locator): Promise<Locator> {
  const button = speakHoldButton(container);
  await expect(button).toBeEnabled();
  const center = await buttonCenter(button);
  await button.dispatchEvent('pointerdown', center ? { ...POINTER_HOLD, ...center } : POINTER_HOLD);
  return button;
}

/** Presses the hold-to-speak button and waits until the active-hold `Starting…` state appears. */
export async function beginSpeakStarting(container: Locator): Promise<Locator> {
  const button = await pressSpeakHold(container);
  await expect(container.getByRole('button', { name: 'Starting…' })).toBeVisible();
  return button;
}

/** Presses the hold-to-speak button and waits until the recording state starts. */
export async function beginSpeakHold(container: Locator): Promise<Locator> {
  const button = await pressSpeakHold(container);
  await expect(container.getByText(/Recording… 0:00/)).toBeVisible();
  return button;
}

/** Moves the held pointer outside the button beyond the 12px cancel tolerance. */
export async function dragSpeakHoldOutside(button: Locator): Promise<SpeakPointerPoint> {
  const point = await pointOutsideButton(button);
  await button.dispatchEvent('pointermove', { ...POINTER_HOLD, ...point });
  return point;
}

/** Moves the held pointer back to the center of the button. */
export async function dragSpeakHoldInside(button: Locator): Promise<SpeakPointerPoint> {
  const point = await buttonCenter(button);
  if (!point) {
    throw new Error('Speak hold button has no bounding box.');
  }
  await button.dispatchEvent('pointermove', { ...POINTER_HOLD, ...point });
  return point;
}

/** Releases a held speak button at explicit viewport coordinates. */
export async function endSpeakHoldAt(button: Locator, point: SpeakPointerPoint): Promise<void> {
  await button.dispatchEvent('pointerup', { ...POINTER_HOLD, ...point });
}

/** Releases a held speak button inside its bounds. */
export async function endSpeakHold(button: Locator): Promise<void> {
  const center = await buttonCenter(button);
  await button.dispatchEvent('pointerup', center ? { ...POINTER_HOLD, ...center } : POINTER_HOLD);
}

/** Releases a held speak button outside the 12px cancel tolerance to cancel silently. */
export async function cancelSpeakHold(button: Locator): Promise<void> {
  const point = await pointOutsideButton(button);
  await endSpeakHoldAt(button, point);
}

/** Holds the speak button, waits for recording to begin, and releases it. */
export async function holdAndReleaseSpeak(container: Locator): Promise<void> {
  const button = await beginSpeakHold(container);
  await endSpeakHold(button);
}
