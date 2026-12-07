import { expect as baseExpect, test, type Page, type TestInfo } from '@playwright/test';
import { DEMO_ARTICLES, seedDemoArticles } from './support/articles.ts';
import { ensureClerkUser, signInAndOpen, testEmail } from './support/clerk.ts';
import { inviteMember } from './support/members.ts';
import { RESILIENT, seedReviewCard, STICKY } from './support/review-cards.ts';

// Saving looked-up words and keeping the vocabulary (.docs/design/screens.md, 保存到生词本,
// Vocabulary and 词卡详情) against the demo article of the confirmed prototype. The application
// calls the stand-in for OpenAI of e2e/support/openai-double.ts, which gives the prototype's
// explanations, says which saved meaning is the same and writes the Translate options.

// Signing in through Clerk takes a good part of the default 30 seconds, and with both browsers
// running side by side a request to the built application can take several seconds; the tests
// of this file run one after another in one worker per browser.
test.describe.configure({ mode: 'default', timeout: 120_000 });
const expect = baseExpect.configure({ timeout: 20_000 });

test.beforeAll(async () => {
  test.setTimeout(120_000);
  await seedDemoArticles();
});

const lunar = DEMO_ARTICLES[0];

/** A signed-in member who accepted the terms, reading the demo article about lunar dust. */
async function memberReading(signInPage: Page, role: string, testInfo: TestInfo) {
  const email = testEmail(role, testInfo);
  await ensureClerkUser(email);
  await inviteMember(email);
  await signInPage.goto('/sign-in');
  const page = await signInAndOpen(signInPage, email, '/license');
  const accepted = await page.request.post('/api/terms/acceptance', { data: { version: 1 } });
  expect(accepted.status()).toBe(200);
  await page.goto(`/articles/${lunar.id}`);
  await expect(page.getByRole('heading', { name: lunar.title, level: 1 })).toBeVisible();
  return page;
}

/** The explanations of a lemma, the lowest layer first. */
const explanations = (page: Page, name: string) =>
  page.getByRole('region', { name: `Explanation of ${name}` });

test('a member saves a word, replaces it with the same meaning, finds it and deletes it', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberReading(signInPage, 'vocabulary', testInfo);

  await page.locator('[data-sentence] span', { hasText: /^resilient$/ }).click();
  const first = explanations(page, 'resilient').first();
  await expect(first.getByText('有韧性的；经得起损耗的')).toBeVisible();
  await first.getByRole('button', { name: 'Add word' }).click();
  await expect(page.getByText('Saved to Vocabulary.')).toBeVisible();
  await expect(first.getByRole('button', { name: 'Saved to Vocabulary' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await first.getByRole('button', { name: 'Next example' }).click();
  await first.getByText('Resilient', { exact: true }).click();
  await expect(explanations(page, 'resilient')).toHaveCount(2);
  const nested = explanations(page, 'resilient').last();
  await expect(first).toHaveAttribute('inert', '');
  await nested.getByRole('button', { name: 'Add word' }).click();
  const dialog = page.getByRole('dialog', { name: 'Replace saved word?' });
  await expect(dialog.getByText('resilient · adjective')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Replace' }).click();
  await expect(page.getByText('Saved word replaced. Review progress is unchanged.')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(nested.getByRole('button', { name: 'Saved to Vocabulary' })).toBeVisible();

  await page.getByRole('link', { name: /^Vocabulary/ }).click();
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  await expect(page.getByText('1 word', { exact: true })).toBeVisible();
  await expect(page.getByText('adjective · 有韧性的；经得起损耗的')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Spell, Round 1, —' })).toBeVisible();

  const card = page.getByRole('button', { name: 'resilient', exact: true });
  await card.click();
  await expect(page.getByRole('heading', { name: 'resilient', level: 1 })).toBeVisible();
  await expect(page.getByText('1 / 2')).toBeVisible();
  await page.getByRole('button', { name: 'Close word and return to Vocabulary' }).click();
  await expect(card).toBeFocused();

  // Pressing Delete on a focused card title opens Delete word?, and cancelling restores focus.
  await page.keyboard.press('Delete');
  const deleteOne = page.getByRole('dialog', { name: 'Delete word?' });
  await expect(deleteOne.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await deleteOne.getByRole('button', { name: 'Cancel' }).click();
  await expect(deleteOne).toHaveCount(0);
  await expect(card).toBeFocused();

  // ArrowRight and ArrowLeft switch between All, New, Ongoing and Archived tabs.
  const stateTabs = page.getByRole('tablist', { name: 'Word state' });
  const stateTab = (name: string) => stateTabs.getByRole('tab', { name, exact: true });
  await stateTab('All').focus();
  await page.keyboard.press('ArrowRight');
  await expect(stateTab('New')).toBeFocused();
  await expect(stateTab('New')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('1 word', { exact: true })).toBeVisible();

  await page.keyboard.press('ArrowRight');
  await expect(stateTab('Ongoing')).toBeFocused();
  await expect(stateTab('Ongoing')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('0 words', { exact: true })).toBeVisible();

  await page.keyboard.press('ArrowRight');
  await expect(stateTab('Archived')).toBeFocused();
  await expect(stateTab('Archived')).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('ArrowLeft');
  await expect(stateTab('Ongoing')).toBeFocused();
  await expect(stateTab('Ongoing')).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('ArrowLeft');
  await expect(stateTab('New')).toBeFocused();
  await expect(stateTab('New')).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('ArrowLeft');
  await expect(stateTab('All')).toBeFocused();
  await expect(stateTab('All')).toHaveAttribute('aria-selected', 'true');
  await expect(card).toBeVisible();

  await page.getByRole('button', { name: 'Select words' }).click();
  await page.getByRole('checkbox', { name: 'Select resilient' }).check();
  await page.getByRole('button', { name: 'Delete 1 selected words' }).click();
  const confirmation = page.getByRole('dialog', { name: 'Delete word?' });
  await expect(
    confirmation.getByText('resilient. Review progress will also be deleted.'),
  ).toBeVisible();
  await confirmation.getByRole('button', { name: 'Delete' }).click();

  await expect(page.getByText('1 word deleted.')).toBeVisible();
  await expect(
    page.getByText('No words yet. Select a word while reading to look it up.'),
  ).toBeVisible();
});

test('desktop keyboard shortcuts control Vocabulary tabs, filters, detail view and multi-select', async ({
  page: signInPage,
}, testInfo) => {
  const email = testEmail('keyboard-vocab', testInfo);
  await ensureClerkUser(email);
  await inviteMember(email);
  const due = { round: 2, dueInMinutes: -60 };
  await seedReviewCard(email, {
    ...RESILIENT,
    progress: { speak: due, spell: due, translate: due },
  });
  await seedReviewCard(email, { ...STICKY, savedMinutesAgo: 30 });

  await signInPage.goto('/sign-in');
  const page = await signInAndOpen(signInPage, email, '/license');
  const accepted = await page.request.post('/api/terms/acceptance', { data: { version: 1 } });
  expect(accepted.status()).toBe(200);

  await page.goto('/vocabulary');
  await expect(page.getByRole('heading', { name: 'Vocabulary', level: 1 })).toBeVisible();
  await expect(page.getByText('2 words', { exact: true })).toBeVisible();

  // / focuses search and Escape blurs it.
  const search = page.getByRole('textbox', { name: 'Search words, examples, 中文' });
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).not.toBeFocused();

  // 1–4 switch between All, New, Ongoing and Archived status tabs.
  const stateTabs = page.getByRole('tablist', { name: 'Word state' });
  const stateTab = (name: string) => stateTabs.getByRole('tab', { name, exact: true });
  await page.keyboard.press('2');
  await expect(stateTab('New')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('1 word', { exact: true })).toBeVisible();
  await page.keyboard.press('3');
  await expect(stateTab('Ongoing')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('1 word', { exact: true })).toBeVisible();
  await page.keyboard.press('4');
  await expect(stateTab('Archived')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('0 words', { exact: true })).toBeVisible();
  await page.keyboard.press('1');
  await expect(stateTab('All')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('2 words', { exact: true })).toBeVisible();

  // r focuses the review bar (ArrowRight steps modes), f focuses the filter bar (ArrowRight steps
  // filters), and s opens the Sort popover.
  await page.keyboard.press('r');
  await expect(page.locator('[data-review-mode="speak"]')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('[data-review-mode="spell"]')).toBeFocused();

  await page.keyboard.press('f');
  await expect(page.getByRole('button', { name: 'Filter Speak round' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('button', { name: 'Filter Spell round' })).toBeFocused();

  await page.keyboard.press('s');
  await expect(page.getByRole('dialog', { name: 'Sort' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Sort' })).toHaveCount(0);

  // ArrowDown + Enter opens Card Detail; p, e, ArrowRight, w and b work on Card Detail.
  const resilientCard = page.getByRole('button', { name: 'resilient', exact: true });
  await page.keyboard.press('ArrowDown');
  await expect(resilientCard).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/vocabulary\/[^/]+$/);
  await expect(page.getByRole('heading', { name: 'resilient', level: 1 })).toBeVisible();
  await expect(page.getByText('1 / 2')).toBeVisible();

  const cardWordAudio = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/media/playback') &&
      request.method() === 'POST' &&
      (request.postDataJSON() as { kind?: string } | null)?.kind === 'card-word',
  );
  await page.keyboard.press('p');
  await cardWordAudio;
  await expect(page.getByRole('main').getByRole('alert')).toContainText(
    "Audio isn't available right now.",
  );

  const cardExampleAudio = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/media/playback') &&
      request.method() === 'POST' &&
      (request.postDataJSON() as { kind?: string } | null)?.kind === 'card-example',
  );
  await page.keyboard.press('e');
  await cardExampleAudio;

  await page.keyboard.press('ArrowRight');
  await expect(page.getByText('2 / 2')).toBeVisible();
  await expect(page.getByText('Example 2 of 2')).toBeVisible();

  await page.keyboard.press('w');
  await expect(page.getByRole('dialog', { name: 'Select words' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Select words' })).toHaveCount(0);

  await page.keyboard.press('b');
  await expect(page).toHaveURL(/\/vocabulary$/);
  await expect(resilientCard).toBeFocused();

  // x enters multi-select and toggles the focused word, a toggles Loaded select-all, Delete opens
  // the batch confirmation dialog (Escape cancels), and Escape exits select mode.
  await page.keyboard.press('x');
  const selectionBar = page.getByRole('region', { name: 'Selected words' });
  await expect(selectionBar).toBeVisible();
  await expect(selectionBar.getByText('1 selected')).toBeVisible();
  const resilientCheckbox = page.getByRole('checkbox', { name: 'Select resilient' });
  await expect(resilientCheckbox).toBeChecked();

  await page.keyboard.press('x');
  await expect(resilientCheckbox).not.toBeChecked();
  await expect(selectionBar.getByText('0 selected')).toBeVisible();
  await page.keyboard.press('x');
  await expect(resilientCheckbox).toBeChecked();

  await page.keyboard.press('a');
  await expect(selectionBar.getByText('2 selected')).toBeVisible();
  await page.keyboard.press('a');
  await expect(selectionBar.getByText('0 selected')).toBeVisible();
  await page.keyboard.press('a');
  await expect(selectionBar.getByText('2 selected')).toBeVisible();

  await page.keyboard.press('Delete');
  const batchDelete = page.getByRole('dialog', { name: 'Delete 2 words?' });
  await expect(batchDelete).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(batchDelete).toHaveCount(0);
  await expect(selectionBar).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(selectionBar).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Select words' })).toBeFocused();
});
