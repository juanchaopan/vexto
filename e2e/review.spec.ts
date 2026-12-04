import { expect as baseExpect, test, type Page, type TestInfo } from '@playwright/test';
import { ensureClerkUser, signInAndOpen, testEmail } from './support/clerk.ts';
import { inviteMember } from './support/members.ts';
import { RESILIENT, seedReviewCard, STICKY, type ReviewCardSeed } from './support/review-cards.ts';
import { holdAndReleaseSpeak, installSpeakRecorder } from './support/speak-recorder.ts';

// Reviewing the vocabulary (.docs/design/screens.md, 复习, Speak, Spell and Translate) with cards
// written straight to the database: from Vocabulary into each review, right, wrong, homophone,
// invalid and archiving answers, the counts on the top bar and the mode buttons moving with them,
// the empty review, and back to Vocabulary with the focus on the mode's button. Due times count
// from the database's time. The Vocabulary screen stays in the page while hidden, so the review's
// texts are looked for in the screen that shows.

// Signing in through Clerk takes a good part of the default 30 seconds, and with both browsers
// running side by side a request to the built application can take several seconds; the tests
// of this file run one after another in one worker per browser.
test.describe.configure({ mode: 'default', timeout: 120_000 });
const expect = baseExpect.configure({ timeout: 20_000 });

const due = { round: 2, dueInMinutes: -60 };
const waiting = { round: 1, dueInMinutes: 1440 };
const complete = { round: 7, dueInMinutes: null };

const CURRANT: ReviewCardSeed = {
  lemma: 'currant',
  pos: 'noun',
  meaningZh: '红醋栗；无核小葡萄干',
  examples: ['The tart was topped with a bright red currant.'],
  wrongMeanings: ['河流；水流', '电流；潮流', '季节；时节'],
  progress: { speak: { round: 1, dueInMinutes: -30 }, spell: waiting, translate: waiting },
};

const PERSPECTIVE: ReviewCardSeed = {
  lemma: 'perspective',
  pos: 'noun',
  meaningZh: '观点；视角',
  examples: ['Living abroad gave him a new perspective on his hometown.'],
  wrongMeanings: ['距离；间隔', '工具；器具', '季节；时节'],
  progress: { speak: { round: 6, dueInMinutes: -10 }, spell: complete, translate: complete },
};

const DEFAULT_CARDS: readonly ReviewCardSeed[] = [
  { ...RESILIENT, progress: { speak: due, spell: due, translate: due } },
  { ...STICKY, savedMinutesAgo: 30 },
];

/** A signed-in member who accepted the terms, with `cards`, on the Vocabulary screen. */
async function memberWithCards(
  signInPage: Page,
  role: string,
  testInfo: TestInfo,
  cards: readonly ReviewCardSeed[] = DEFAULT_CARDS,
) {
  const email = testEmail(role, testInfo);
  await ensureClerkUser(email);
  await inviteMember(email);
  for (const card of cards) {
    await seedReviewCard(email, card);
  }
  await signInPage.goto('/sign-in');
  const page = await signInAndOpen(signInPage, email, '/license');
  const accepted = await page.request.post('/api/terms/acceptance', { data: { version: 1 } });
  expect(accepted.status()).toBe(200);
  await page.goto('/vocabulary');
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  return page;
}

const topBar = (page: Page, due: number, fresh: number) =>
  page.getByRole('link', { name: `Vocabulary, ${due} due reviews, ${fresh} new reviews` });

/** The screen that shows. */
const shown = (page: Page) => page.getByRole('main');

const button = (page: Page, name: string) => shown(page).getByRole('button', { name, exact: true });

const option = (page: Page, meaning: string) =>
  shown(page)
    .getByRole('group', { name: 'Options' })
    .getByRole('button', { name: new RegExp(`^${meaning}`) });

async function submitAndSee(page: Page, result: string) {
  await button(page, 'Submit').click();
  await expect(shown(page).getByText(result, { exact: true })).toBeVisible();
}

async function nextIsEmpty(page: Page) {
  await button(page, 'Next').click();
  await expect(shown(page).getByText('No reviews due.')).toBeVisible();
  await expect(shown(page).getByText('Next review in 10 mins.')).toBeVisible();
}

async function close(page: Page) {
  await button(page, 'Close review and return to Vocabulary').click();
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
}

test('a member spells a word right and one wrong, and goes back to Vocabulary', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberWithCards(signInPage, 'review-spell', testInfo);
  await expect(topBar(page, 3, 3)).toBeVisible();

  await page.getByRole('button', { name: 'Spell, 1 due, 1 new' }).click();
  await expect(page.getByRole('heading', { name: 'Spell', level: 1 })).toBeVisible();
  await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();
  await expect(shown(page).getByText('Round 3')).toBeVisible();
  await expect(shown(page).getByRole('img', { name: 'Hidden word' })).toHaveCount(1);
  const answer = shown(page).getByRole('textbox', { name: 'Your answer' });
  await answer.fill('Resilient');
  // Keyboard flow in Spell: Enter submits the answer and a second Enter advances to Next.
  await page.keyboard.press('Enter');
  await expect(
    shown(page).getByText('Correct · Next review in 4 days', { exact: true }),
  ).toBeVisible();
  await expect(topBar(page, 2, 3)).toBeVisible();

  await page.keyboard.press('Enter');
  await expect(shown(page).getByText(STICKY.meaningZh, { exact: true })).toBeVisible();
  await expect(shown(page).getByText('Round 1')).toBeVisible();
  await answer.fill('stiky');
  await submitAndSee(page, 'sticky · Try again in 10 mins');
  await expect(topBar(page, 2, 2)).toBeVisible();
  await nextIsEmpty(page);

  await close(page);
  await expect(page.getByRole('button', { name: 'Spell, 0 due, 0 new' })).toBeFocused();
  await expect(page.getByRole('group', { name: 'Spell, Round 4, 4 days' })).toBeVisible();
});

test('a member chooses a wrong meaning and a right one, and goes back to Vocabulary', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberWithCards(signInPage, 'review-translate', testInfo);

  await page.getByRole('button', { name: 'Translate, 1 due, 1 new' }).click();
  await expect(page.getByRole('heading', { name: 'Translate', level: 1 })).toBeVisible();
  await expect(shown(page).getByText('Round 3')).toBeVisible();
  // Keyboard flow in Translate: digit 1-4 chooses the option, Enter submits, Enter advances Next.
  const optionButtons = shown(page).getByRole('group', { name: 'Options' }).getByRole('button');
  const labels = await optionButtons.allTextContents();
  const wrongIndex = labels.findIndex((text) => text.startsWith(RESILIENT.wrongMeanings[0]));
  expect(wrongIndex).toBeGreaterThanOrEqual(0);
  await page.keyboard.press(String(wrongIndex + 1));
  await expect(option(page, RESILIENT.wrongMeanings[0])).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Enter');
  await expect(
    shown(page).getByText(`${RESILIENT.meaningZh} · Try again in 10 mins`, { exact: true }),
  ).toBeVisible();
  await expect(option(page, RESILIENT.wrongMeanings[0])).toBeDisabled();
  await expect(topBar(page, 2, 3)).toBeVisible();

  await page.keyboard.press('Enter');
  await expect(shown(page).getByText('Round 1')).toBeVisible();
  await option(page, STICKY.meaningZh).click();
  await submitAndSee(page, 'Correct · Next review in 1 day');
  await expect(topBar(page, 2, 2)).toBeVisible();
  await nextIsEmpty(page);

  await close(page);
  await expect(page.getByRole('button', { name: 'Translate, 0 due, 0 new' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Spell, 1 due, 1 new' })).toBeVisible();
});

test('a member speaks exact, homophone, invalid, wrong and archiving words, then goes back to Vocabulary', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberWithCards(signInPage, 'review-speak', testInfo, [
    { ...RESILIENT, progress: { speak: due, spell: due, translate: due } },
    CURRANT,
    PERSPECTIVE,
    { ...STICKY, savedMinutesAgo: 10, progress: { spell: waiting, translate: waiting } },
  ]);
  await expect(topBar(page, 5, 1)).toBeVisible();

  await page.getByRole('button', { name: 'Speak, 3 due, 1 new' }).click();
  await expect(page.getByRole('heading', { name: 'Speak', level: 1 })).toBeVisible();
  await expect(shown(page).getByText(RESILIENT.meaningZh, { exact: true })).toBeVisible();
  await expect(shown(page).getByText('adjective', { exact: true })).toBeVisible();
  await expect(shown(page).getByRole('button', { name: 'Play the full example' })).toBeVisible();
  await expect(shown(page).getByText('Round 3')).toBeVisible();
  const promptText = (await shown(page).textContent()) ?? '';
  expect(promptText.toLowerCase()).not.toContain('resilient');
  expect(promptText).not.toContain(RESILIENT.examples[0]);
  expect(promptText).not.toContain(RESILIENT.examples[1]);

  await installSpeakRecorder(page, [
    { kind: 'clip', payload: 'transcript-blank', durationSeconds: 1.2 },
    { kind: 'clip', payload: 'transcript:Resilient.', durationSeconds: 1.8 },
    { kind: 'clip', payload: 'transcript:Current.', durationSeconds: 1.8 },
    { kind: 'clip', payload: 'transcript:perspective', durationSeconds: 1.8 },
    { kind: 'clip', payload: 'transcript:ship', durationSeconds: 1.8 },
  ]);

  await holdAndReleaseSpeak(shown(page));
  await expect(shown(page).getByText('Recorded · 1.2s')).toBeVisible();
  await submitAndSee(page, "Couldn't hear a word. Try again.");
  await expect(topBar(page, 5, 1)).toBeVisible();
  await expect(button(page, 'Hold to re-record')).toBeEnabled();
  await expect(button(page, 'Submit')).toBeEnabled();

  await holdAndReleaseSpeak(shown(page));
  await expect(shown(page).getByText('Recorded · 1.8s')).toBeVisible();
  await submitAndSee(page, 'Correct · Next review in 4 days');
  await expect(topBar(page, 4, 1)).toBeVisible();

  await button(page, 'Next').click();
  await expect(shown(page).getByText(CURRANT.meaningZh, { exact: true })).toBeVisible();
  await expect(shown(page).getByText('Round 2')).toBeVisible();
  await holdAndReleaseSpeak(shown(page));
  await submitAndSee(page, 'Correct · Next review in 2 days');
  await expect(topBar(page, 3, 1)).toBeVisible();

  await button(page, 'Next').click();
  await expect(shown(page).getByText(PERSPECTIVE.meaningZh, { exact: true })).toBeVisible();
  await expect(shown(page).getByText('Round 7')).toBeVisible();
  await holdAndReleaseSpeak(shown(page));
  await submitAndSee(page, 'Correct · Complete');
  await expect(topBar(page, 2, 1)).toBeVisible();

  await button(page, 'Next').click();
  await expect(shown(page).getByText(STICKY.meaningZh, { exact: true })).toBeVisible();
  await expect(shown(page).getByText('Round 1')).toBeVisible();
  await holdAndReleaseSpeak(shown(page));
  await submitAndSee(page, 'sticky · Try again in 10 mins');
  await expect(topBar(page, 2, 0)).toBeVisible();
  await nextIsEmpty(page);

  await close(page);
  await expect(page.getByRole('button', { name: 'Speak, 0 due, 0 new' })).toBeFocused();
  await page
    .getByRole('tablist', { name: 'Word state' })
    .getByRole('tab', { name: 'Archived', exact: true })
    .click();
  await expect(page.getByText('1 word', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'perspective', exact: true })).toBeVisible();
});
