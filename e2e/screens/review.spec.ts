import { expect as baseExpect, test, type Page } from '@playwright/test';
import { withDatabase } from '../support/members.ts';
import {
  DEMO_WORDS,
  RESILIENT,
  type ProgressSeed,
  type ReviewCardSeed,
} from '../support/review-cards.ts';
import {
  captureScreen,
  demoAccount,
  dropRequests,
  expectShell,
  failRequests,
  holdAutoAdvance,
  holdRequests,
  settleScreen,
  UNAVAILABLE,
  withDemoWords,
  type DemoAccount,
} from '../support/screens.ts';
import {
  beginSpeakHold,
  beginSpeakStarting,
  cancelSpeakHold,
  dragSpeakHoldOutside,
  endSpeakHold,
  holdAndReleaseSpeak,
  installSpeakRecorder,
  resolvePendingSpeakStart,
  triggerSpeakAutoStop,
} from '../support/speak-recorder.ts';

// Speak, Spell and Translate reviews in their confirmed states (.docs/design/screens, 43–50, 63,
// 71–74, 76–80, 91–92, 94), with the demo account's nine saved words: `resilient` is the first due
// word of all three modes, at round 2, so its question is Round 3 and a right answer waits 4 days.

test.describe.configure({ mode: 'default', timeout: 120_000 });
const expect = baseExpect.configure({ timeout: 20_000 });

let account: DemoAccount;
let page: Page;

test.beforeAll(async ({ browser }, testInfo) => {
  test.setTimeout(180_000);
  account = await demoAccount(browser, testInfo, 'review');
  page = account.page;
});

test.afterEach(async () => {
  await settleScreen(page);
});

test.afterAll(async () => {
  await account?.close();
});

/** The screen that shows; the Vocabulary screen may stay in the page, hidden. */
const shown = () => page.getByRole('main');
const button = (name: string) => shown().getByRole('button', { name, exact: true });
const answerBox = () => shown().getByRole('textbox', { name: 'Your answer' });
const option = (meaning: string) =>
  shown()
    .getByRole('group', { name: 'Options' })
    .getByRole('button', { name: new RegExp(`^${meaning}`) });

const MODE_TITLES = { speak: 'Speak', spell: 'Spell', translate: 'Translate' } as const;
type ReviewMode = keyof typeof MODE_TITLES;

/** Opens the review of `mode` with the demo vocabulary (or `seeds`). */
async function openReview(
  mode: ReviewMode,
  seeds: readonly ReviewCardSeed[] = DEMO_WORDS,
  counts = { due: 7, new: 7 },
) {
  await withDemoWords(page, account.email, seeds);
  await account.open(`/review/${mode}`);
  await expect(page.getByRole('heading', { name: MODE_TITLES[mode], level: 1 })).toBeVisible();
  await expectShell(page, counts);
}

/** The question about `resilient`. */
async function openQuestion(mode: ReviewMode) {
  await openReview(mode);
  await expect(shown().getByText('Round 3')).toBeVisible();
}

async function submitAndSee(result: string) {
  await button('Submit').click();
  await expect(shown().getByText(result, { exact: true })).toBeVisible();
}

/**
 * The design's state of an empty Spell review: every Spell word that was new or due waits 3
 * hours plus an hour for each place in the saving order, at round 1 or more, so the nearest
 * waits 4 hours.
 */
function nothingDueInSpell(): ReviewCardSeed[] {
  return DEMO_WORDS.map((word, index) => {
    const spell: ProgressSeed = word.progress?.spell ?? { round: 0, dueInMinutes: null };
    const isNew = spell.round === 0 && spell.dueInMinutes === null;
    const isDue = spell.dueInMinutes !== null && spell.dueInMinutes <= 0;
    if (!isNew && !isDue) {
      return word;
    }
    const waiting = { round: Math.max(1, spell.round), dueInMinutes: 180 + (index + 1) * 60 };
    return { ...word, progress: { ...word.progress, spell: waiting } };
  });
}

test('43 and 44 a Spell question, answered right', async () => {
  await openQuestion('spell');
  await expect(shown().getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();
  await captureScreen(page, '43-review-spell');

  await answerBox().fill('resilient');
  await submitAndSee('Correct · Next review in 4 days');
  await expectShell(page, { due: 6, new: 7 });
  await captureScreen(page, '44-review-spell-correct');
});

test('45 a Spell question answered wrong', async () => {
  await openQuestion('spell');
  await answerBox().fill('resiliant');
  await submitAndSee('resilient · Try again in 10 mins');
  await expectShell(page, { due: 6, new: 7 });
  await captureScreen(page, '45-review-spell-wrong');
});

test('46 and 47 a Translate question, answered right', async () => {
  await openQuestion('translate');
  await expect(option(RESILIENT.meaningZh)).toBeVisible();
  await captureScreen(page, '46-review-translate');

  await holdAutoAdvance(page);
  await option(RESILIENT.meaningZh).click();
  await expect(shown().getByText('Correct · Next review in 4 days', { exact: true })).toBeVisible();
  await expectShell(page, { due: 6, new: 7 });
  await captureScreen(page, '47-review-translate-answered');
});

test('63 a Translate question answered wrong', async () => {
  await openQuestion('translate');
  await holdAutoAdvance(page);
  await option(RESILIENT.wrongMeanings[0]).click();
  await expect(
    shown().getByText(`${RESILIENT.meaningZh} · Try again in 10 mins`, { exact: true }),
  ).toBeVisible();
  await expectShell(page, { due: 6, new: 7 });
  await captureScreen(page, '63-review-translate-wrong');
});

test('48 nothing due, the next review in 4 hours', async () => {
  await openReview('spell', nothingDueInSpell(), { due: 4, new: 5 });
  await expect(shown().getByText('No reviews due.')).toBeVisible();
  await expect(shown().getByText('Next review in 4 hours.')).toBeVisible();
  await captureScreen(page, '48-review-empty');
});

test('49 an answer sent offline', async () => {
  await openQuestion('spell');
  await answerBox().fill('resilient');
  await dropRequests(page, '**/api/review/submit');
  await submitAndSee('Not saved. Reconnect to check the result.');
  await expect(button('Retry')).toBeVisible();
  await captureScreen(page, '49-review-offline');
});

test('50 the word changed on another device', async () => {
  await openQuestion('spell');
  await answerBox().fill('resilient');
  // Another device answers the question first.
  await withDatabase(async (sql) => {
    await sql`
      UPDATE review_progress SET round = 3, due_at = now() + interval '4 days'
      WHERE mode = 'spell' AND card_id IN (
        SELECT cards.id FROM vocabulary_cards cards JOIN members ON members.id = cards.owner_id
        WHERE members.email = ${account.email} AND cards.lemma = ${RESILIENT.lemma})`;
  });
  await submitAndSee('This word changed on another device.');
  await expectShell(page, { due: 6, new: 7 });
  await captureScreen(page, '50-review-changed');
});

test('71 the next question failing to load', async () => {
  await failRequests(page, '**/api/review/next**');
  await openReview('spell');
  await expect(shown().getByText("Couldn't load the next review.")).toBeVisible();
  await captureScreen(page, '71-review-load-failed');
});

test('72 the server failing to save the answer', async () => {
  await openQuestion('spell');
  await answerBox().fill('resilient');
  await failRequests(page, '**/api/review/submit', UNAVAILABLE);
  await button('Submit').click();
  await expect(page.getByText("Couldn't save your answer.")).toBeVisible();
  await expect(answerBox()).toBeEditable();
  await captureScreen(page, '72-review-submit-failed');
});

test('73, 74 and 76 a Speak question: prompt, recording and answered right', async () => {
  await openQuestion('speak');
  await expect(shown().getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();
  await expect(button('Hold to speak')).toBeEnabled();
  await captureScreen(page, '73-review-speak');

  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 1.8 },
  ]);
  const hold = await beginSpeakHold(shown());
  const now = await page.evaluate(() => Date.now());
  await page.clock.setFixedTime(now + 2100);
  await expect(shown().getByText('Recording… 0:02')).toBeVisible();
  await expect(shown().getByRole('button', { name: 'Play the full example' })).toBeDisabled();
  await expect(button('Submit')).toBeDisabled();
  await captureScreen(page, '74-review-speak-recording');

  const releasePlayback = await holdRequests(page, '**/api/media/playback');
  try {
    await endSpeakHold(hold);
    await expect(
      shown().getByText('Correct · resilient · Next review in 4 days', { exact: true }),
    ).toBeVisible();
    await expect(button('Hold to speak')).toBeDisabled();
    await expectShell(page, { due: 6, new: 7 });
    await captureScreen(page, '76-review-speak-correct');
  } finally {
    await releasePlayback();
  }
});

test('77 a Speak question answered wrong', async () => {
  await openQuestion('speak');
  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript:ship', durationSeconds: 1.8 },
  ]);
  const releasePlayback = await holdRequests(page, '**/api/media/playback');
  try {
    await holdAndReleaseSpeak(shown());
    await expect(
      shown().getByText('resilient · Try again in 10 mins', { exact: true }),
    ).toBeVisible();
    await expect(button('Hold to speak')).toBeDisabled();
    await expectShell(page, { due: 6, new: 7 });
    await captureScreen(page, '77-review-speak-wrong');
  } finally {
    await releasePlayback();
  }
});

test('78 a Speak recording with no recognizable word', async () => {
  await openQuestion('speak');
  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript-blank', durationSeconds: 1.2 },
  ]);
  await holdAndReleaseSpeak(shown());
  await expect(
    shown().getByText("Couldn't hear a word. Try again.", { exact: true }),
  ).toBeVisible();
  await expect(button('Hold to speak')).toBeEnabled();
  await expect(button('Submit')).toBeEnabled();
  await expectShell(page, { due: 7, new: 7 });
  await captureScreen(page, '78-review-speak-invalid');
});

test('79 microphone access denied in Speak review', async () => {
  await openQuestion('speak');
  await installSpeakRecorder(page, [
    { kind: 'error', message: 'Microphone access is needed for Speak review.' },
  ]);
  const hold = button('Hold to speak');
  await hold.dispatchEvent('pointerdown', { button: 0, pointerId: 1, isPrimary: true });
  await hold.dispatchEvent('pointerup', { button: 0, pointerId: 1, isPrimary: true });
  await expect(shown().getByRole('alert')).toHaveText(
    'Microphone access is needed for Speak review.',
  );
  await captureScreen(page, '79-review-speak-mic-denied');
});

test('80 a Speak answer sent offline', async () => {
  await openQuestion('speak');
  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 1.8 },
  ]);
  await dropRequests(page, '**/api/review/speak');
  await holdAndReleaseSpeak(shown());
  await expect(
    shown().getByText('Not saved. Reconnect to check the result.', { exact: true }),
  ).toBeVisible();
  await expect(button('Hold to speak')).toBeDisabled();
  await expect(button('Retry')).toBeVisible();
  await expectShell(page, { due: 7, new: 7 });
  await captureScreen(page, '80-review-speak-offline');
});

test('91 starting a Speak recording while waiting for the microphone', async () => {
  await openQuestion('speak');
  await expect(button('Hold to speak')).toBeEnabled();
  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 1.8, deferStart: true },
  ]);
  const hold = await beginSpeakStarting(shown());
  await expect(hold).toHaveAttribute('aria-busy', 'true');
  await expect(shown().getByRole('button', { name: 'Play the full example' })).toBeDisabled();
  await expect(button('Submit')).toBeDisabled();
  await captureScreen(page, '91-review-speak-starting');

  await dragSpeakHoldOutside(hold);
  await cancelSpeakHold(hold);
  await resolvePendingSpeakStart(page);
  await expect(button('Hold to speak')).toBeEnabled();
});

test('92 dragging outside the hold button to cancel a Speak recording', async () => {
  await openQuestion('speak');
  await expect(button('Hold to speak')).toBeEnabled();
  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 1.8 },
  ]);
  const hold = await beginSpeakHold(shown());
  const now = await page.evaluate(() => Date.now());
  await page.clock.setFixedTime(now + 2100);
  await expect(shown().getByText('Recording… 0:02')).toBeVisible();
  await dragSpeakHoldOutside(hold);
  await expect(shown().getByRole('button', { name: 'Release to cancel' })).toBeVisible();
  await expect(shown().getByText(/Recording…/)).toHaveCount(0);
  await expect(shown().getByRole('button', { name: 'Play the full example' })).toBeDisabled();
  await expect(button('Submit')).toBeDisabled();
  await captureScreen(page, '92-review-speak-cancel');

  await cancelSpeakHold(hold);
  await expect(button('Hold to speak')).toBeEnabled();
});

test('94 Speak recording reaches the 10-second limit', async () => {
  await openQuestion('speak');
  await expect(button('Hold to speak')).toBeEnabled();
  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 10 },
  ]);
  await beginSpeakHold(shown());
  await triggerSpeakAutoStop(page);
  await expect(shown().getByRole('alert')).toHaveText(
    'Recording reached the 10s limit. Hold and try again.',
  );
  await expect(button('Hold to speak')).toBeEnabled();
  await expect(button('Submit')).toBeEnabled();
  await expectShell(page, { due: 7, new: 7 });
  await captureScreen(page, '94-review-speak-timeout');
});
