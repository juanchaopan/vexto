import { expect as baseExpect, test, type Page } from '@playwright/test';
import { DEMO_ARTICLES, sentenceStartMs } from '../support/articles.ts';
import {
  captureScreen,
  demoAccount,
  dropRequests,
  expectShell,
  failRequests,
  holdAudioAt,
  holdNotices,
  holdRequests,
  settleScreen,
  UNAVAILABLE,
  withDemoCounts,
  type ApiFailure,
  type DemoAccount,
} from '../support/screens.ts';

// Sentence grammar analysis in its confirmed states (.docs/design/screens, 82–90), on the demo
// lunar dust article while sentence 3 is playing and sentence 2 is analyzed.

test.describe.configure({ mode: 'default', timeout: 120_000 });
const expect = baseExpect.configure({ timeout: 20_000 });

let account: DemoAccount;
let page: Page;

test.beforeAll(async ({ browser }, testInfo) => {
  test.setTimeout(180_000);
  account = await demoAccount(browser, testInfo, 'grammar');
  page = account.page;
});

test.afterEach(async () => {
  await settleScreen(page);
});

test.afterAll(async () => {
  await account?.close();
});

const lunar = DEMO_ARTICLES[0];
const grammarEndpoint = `**/api/articles/${lunar.id}/sentences/1/grammar`;
const refreshEndpoint = `**/api/articles/${lunar.id}/sentences/1/grammar/*/refresh`;
const CONFLICT: ApiFailure = { status: 409, code: 'CONFLICT', retryable: false };

const player = () => page.getByRole('region', { name: 'Article player' });
const topButton = (name: string) => page.getByRole('button', { name, exact: true }).first();
const grammarCard = () => page.getByRole('region', { name: 'Grammar of sentence 2' });
const analyzeSentence2 = () =>
  page.getByRole('button', { name: 'Analyze sentence 2', exact: true });

/** Opens the lunar dust article playing sentence 3 (3/10) with default 1× speed and no queue. */
async function openPlayingSentence3() {
  await withDemoCounts(account.email);
  await account.open('/license');
  await page.evaluate(() => {
    window.localStorage.removeItem('vexto.playback-speed');
    window.sessionStorage.removeItem('vexto.playback-queue');
  });
  await account.open(`/articles/${lunar.id}`);
  await expect(page.getByRole('heading', { name: lunar.title, level: 1 })).toBeVisible();
  await expectShell(page);
  await topButton('Play article').click();
  await holdAudioAt(page, sentenceStartMs(lunar, 2) + 50);
  await expect(
    page.getByRole('button', { name: 'Pause article at sentence 3', exact: true }),
  ).toBeVisible();
  await expect(player().getByText(`${lunar.title} · 3/10`)).toBeVisible();
}

/** Opens sentence 2's grammar card and waits until the confirmed demo analysis is ready. */
async function openReadyGrammar() {
  await analyzeSentence2().click();
  const card = grammarCard();
  await expect(card.getByText('Structure', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Refresh this analysis' })).toBeEnabled();
  await expect(card.locator('[data-scroll-thumb]')).toBeVisible();
  return card;
}

test('82, 83 and 84 analyzing, ready at top and scrolled to bottom', async () => {
  await openPlayingSentence3();
  const release = await holdRequests(page, grammarEndpoint);
  await analyzeSentence2().click();
  const card = grammarCard();
  await expect(card.getByText('Analyzing…')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Refresh this analysis' })).toBeDisabled();
  await captureScreen(page, '82-grammar-loading');

  await release();
  await expect(card.getByText('Structure', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Refresh this analysis' })).toBeEnabled();
  await expect(card.locator('[data-scroll-thumb]')).toBeVisible();
  await expect(card.locator('[data-scroll-shadow="bottom"]')).toBeVisible();
  await captureScreen(page, '83-grammar');

  await card.locator('[data-floating-body]').evaluate((body) => {
    body.scrollTop = body.scrollHeight;
  });
  await expect(card.locator('[data-scroll-shadow="top"]')).toBeVisible();
  await expect(card.locator('[data-scroll-shadow="bottom"]')).toHaveCount(0);
  await captureScreen(page, '84-grammar-scrolled');
});

test('85 analysis failing', async () => {
  await openPlayingSentence3();
  await failRequests(page, grammarEndpoint, UNAVAILABLE);
  await analyzeSentence2().click();
  const card = grammarCard();
  await expect(card.getByText("Couldn't analyze this sentence.")).toBeVisible();
  await expect(card.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Refresh this analysis' })).toBeDisabled();
  await captureScreen(page, '85-grammar-failed');
});

test('86 analyzing offline', async () => {
  await openPlayingSentence3();
  await dropRequests(page, grammarEndpoint);
  await analyzeSentence2().click();
  const card = grammarCard();
  await expect(card.getByText("You're offline. Connect to analyze sentences.")).toBeVisible();
  await expect(card.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Refresh this analysis' })).toBeDisabled();
  await captureScreen(page, '86-grammar-offline');
});

test('87 refreshing an analysis', async () => {
  await openPlayingSentence3();
  const card = await openReadyGrammar();
  await holdRequests(page, refreshEndpoint);
  const refresh = card.getByRole('button', { name: 'Refresh this analysis' });
  await refresh.click();
  await expect(refresh).toBeDisabled();
  await expect(refresh).toHaveAttribute('aria-busy', 'true');
  await captureScreen(page, '87-grammar-refreshing');
  await card.getByRole('button', { name: 'Close this analysis' }).click();
});

test('88 refresh failing', async () => {
  await openPlayingSentence3();
  const card = await openReadyGrammar();
  await failRequests(page, refreshEndpoint, UNAVAILABLE);
  await card.getByRole('button', { name: 'Refresh this analysis' }).click();
  await expect(page.getByText("Couldn't refresh the analysis.")).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(card.getByText('Structure', { exact: true })).toBeVisible();
  await captureScreen(page, '88-grammar-refresh-failed');
});

test('89 refresh conflict reloads the latest analysis', async () => {
  await openPlayingSentence3();
  const card = await openReadyGrammar();
  await holdNotices(page);
  await failRequests(page, refreshEndpoint, CONFLICT);
  await card.getByRole('button', { name: 'Refresh this analysis' }).click();
  await expect(page.getByText('This analysis was just updated.')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Refresh this analysis' })).toBeEnabled();
  await captureScreen(page, '89-grammar-updated');
});

test('90 looking up a word inside the grammar card', async () => {
  await openPlayingSentence3();
  const card = await openReadyGrammar();
  await card
    .locator('[data-word-start]', { hasText: /^flexible$/ })
    .first()
    .click();
  const flexible = page.getByRole('region', { name: 'Explanation of flexible' });
  await expect(flexible.getByText('灵活的；可弯曲的')).toBeVisible();
  await expect(
    flexible.getByText('Thin rubber keeps the gloves flexible in freezing weather.'),
  ).toBeVisible();
  await expect(page.locator('[data-grammar-layer]')).toHaveAttribute('inert', '');
  await captureScreen(page, '90-grammar-nested-lookup');
});
