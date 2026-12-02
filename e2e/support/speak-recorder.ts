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
  | { kind: 'clip'; payload: string; durationSeconds?: number; mimeType?: string }
  | { kind: 'error'; message: string };

const POINTER_HOLD = { button: 0, pointerId: 1, isPrimary: true };

/** Installs a scripted queue of Speak recordings on the current page window. */
export async function installSpeakRecorder(
  page: Page,
  steps: readonly ScriptedSpeakStep[],
): Promise<void> {
  await page.evaluate((queue) => {
    let index = 0;
    const controller: SpeakRecorderController = {
      start() {
        const step = queue[Math.min(index, queue.length - 1)];
        index += 1;
        if (!step || step.kind === 'error') {
          return Promise.reject(
            new Error(step?.message ?? 'Microphone access is needed for Speak review.'),
          );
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
        return Promise.resolve(active);
      },
    };
    (globalThis as SpeakRecorderWindow).__vextoSpeakRecorder = controller;
  }, steps);
}

/** The hold-to-speak button on the active Speak question screen. */
export function speakHoldButton(container: Locator): Locator {
  return container.getByRole('button', { name: /Hold to speak|Hold to re-record|Recording…/ });
}

/** Presses the hold-to-speak button and waits until the recording state starts. */
export async function beginSpeakHold(container: Locator): Promise<Locator> {
  const button = speakHoldButton(container);
  await button.dispatchEvent('pointerdown', POINTER_HOLD);
  await expect(container.getByText(/Recording… 0:00/)).toBeVisible();
  return button;
}

/** Releases a held speak button. */
export async function endSpeakHold(button: Locator): Promise<void> {
  await button.dispatchEvent('pointerup', POINTER_HOLD);
}

/** Holds the speak button, waits for recording to begin, and releases it. */
export async function holdAndReleaseSpeak(container: Locator): Promise<void> {
  const button = await beginSpeakHold(container);
  await endSpeakHold(button);
}
