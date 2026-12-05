import { randomUUID } from 'node:crypto';
import { expect as baseExpect, test, type Page, type TestInfo } from '@playwright/test';
import { DEMO_ARTICLES, seedCustomArticle, seedDemoArticles } from './support/articles.ts';
import { ensureClerkUser, signInAndOpen, testEmail } from './support/clerk.ts';
import { inviteMember } from './support/members.ts';
import { dropRequests, failRequests, UNAVAILABLE } from './support/screens.ts';

// Sentence grammar analysis (.docs/design/screens.md, 句子语法分析) end-to-end against PostgreSQL,
// the built Next.js application and the OpenAI stand-in: non-pausing playback, chunked sentence &
// syntax tree rendering, nested word lookup, keyboard Tab/Space/Escape focus handling, initial
// error/offline recovery, site-wide caching shared across members, refresh, refresh failure retry,
// and concurrent 409 conflict reload.

test.describe.configure({ mode: 'default', timeout: 120_000 });
const expect = baseExpect.configure({ timeout: 20_000 });

test.beforeAll(async () => {
  test.setTimeout(120_000);
  await seedDemoArticles();
});

const lunar = DEMO_ARTICLES[0];

/** Signs in a member who accepted the terms and opens the requested article. */
async function memberOnArticle(
  signInPage: Page,
  role: string,
  testInfo: TestInfo,
  articleId: string,
  title: string,
) {
  const email = testEmail(role, testInfo);
  await ensureClerkUser(email);
  await inviteMember(email);
  await signInPage.goto('/sign-in');
  const page = await signInAndOpen(signInPage, email, '/license');
  const accepted = await page.request.post('/api/terms/acceptance', { data: { version: 1 } });
  expect(accepted.status()).toBe(200);
  await page.goto(`/articles/${articleId}`);
  await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
  return page;
}

const playerOf = (page: Page) => page.getByRole('region', { name: 'Article player' });

async function expectPlaying(page: Page) {
  const pause = playerOf(page).getByRole('button', { name: 'Pause article' });
  const tap = playerOf(page).getByRole('button', { name: 'Tap to continue' });
  await expect(pause.or(tap)).toBeVisible();
  if (await tap.isVisible()) {
    await tap.click();
  }
  await expect(pause).toBeVisible();
}

test('analyzing a sentence keeps playback running, supports nested lookup and keyboard flow', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberOnArticle(signInPage, 'grammar-reader', testInfo, lunar.id, lunar.title);

  // Start continuous playback from sentence 3, then analyze sentence 2 without pausing playback.
  const playback = page.waitForResponse(
    (response) => response.url().endsWith('/api/media/playback') && response.status() === 200,
  );
  await page.getByRole('button', { name: 'Play from sentence 3', exact: true }).click();
  await playback;
  await expectPlaying(page);
  const pauseSentence3 = page.getByRole('button', {
    name: 'Pause article at sentence 3',
    exact: true,
  });
  await expect(pauseSentence3).toBeVisible();

  await page.getByRole('button', { name: 'Analyze sentence 2', exact: true }).click();

  const card = page.getByRole('region', { name: 'Grammar of sentence 2' });
  await expect(card.getByText('Sentence grammar')).toBeVisible();
  await expect(card.locator('[data-chunk-bar]')).toHaveCount(5);
  await expect(card.locator('.font-bold.text-accent', { hasText: /^limit$/ })).toBeVisible();
  await expect(card.getByText('状语从句', { exact: true })).toBeVisible();
  await expect(card.getByText('过去分词短语（-ed）', { exact: true })).toBeVisible();
  await expect(card.getByText('说明背景，与主句形成对比')).toBeVisible();
  await expect(card.getByText('主句的谓语')).toBeVisible();
  await expect(
    card.getByText(
      '压力服的头盔保护着宇航员的头部，而为了让手指保持灵活而设计的手套，却常常限制了一次太空行走能持续多久。',
    ),
  ).toBeVisible();

  // Playback is still running uninterrupted (it may have advanced past sentence 3).
  await expect(playerOf(page).getByRole('button', { name: 'Pause article' })).toBeVisible();

  // Tapping a word inside the grammar card stacks a lookup popover above it and shifts it left.
  await card
    .locator('[data-word-start]', { hasText: /^flexible$/ })
    .first()
    .click();
  const lookup = page.getByRole('region', { name: 'Explanation of flexible' });
  await expect(lookup.getByText('Word explanation')).toBeVisible();
  await expect(lookup.getByText('灵活的；可弯曲的')).toBeVisible();
  const grammarLayer = page.locator('[data-grammar-layer]');
  await expect(grammarLayer).toHaveAttribute('inert', '');
  const shifted = await grammarLayer.evaluate((element) => element.style.transform);
  expect(shifted).toContain('translateX(-8px)');

  // Escape closes the lookup popover first and restores the grammar card; a second Escape closes it.
  await page.keyboard.press('Escape');
  await expect(lookup).toHaveCount(0);
  await expect(grammarLayer).not.toHaveAttribute('inert');
  await expect(card).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);

  // Keyboard flow: Tab to Analyze sentence 2, Space opens the card without pausing playback,
  // and Escape closes the card and returns focus to Analyze sentence 2.
  const grammarButton = page.getByRole('button', { name: 'Analyze sentence 2', exact: true });
  await page.locator('[data-sentence-play="1"]').focus();
  await page.keyboard.press('Tab');
  await expect(grammarButton).toBeFocused();

  await page.keyboard.press('Space');
  await expect(card.getByText('Structure', { exact: true })).toBeVisible();
  await expect(playerOf(page).getByRole('button', { name: 'Pause article' })).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(grammarButton).toBeFocused();
});

test('initial analysis failure and offline errors show Retry inside the card and recover', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberOnArticle(signInPage, 'grammar-errors', testInfo, lunar.id, lunar.title);
  const endpoint = `**/api/articles/${lunar.id}/sentences/1/grammar`;
  const card = page.getByRole('region', { name: 'Grammar of sentence 2' });

  await failRequests(page, endpoint, UNAVAILABLE);
  await page.getByRole('button', { name: 'Analyze sentence 2', exact: true }).click();
  await expect(card.getByText("Couldn't analyze this sentence.")).toBeVisible();
  await expect(card.getByRole('button', { name: 'Refresh this analysis' })).toBeDisabled();

  await page.unroute(endpoint);
  await dropRequests(page, endpoint);
  await card.getByRole('button', { name: 'Retry' }).click();
  await expect(card.getByText("You're offline. Connect to analyze sentences.")).toBeVisible();
  await expect(card.getByRole('button', { name: 'Refresh this analysis' })).toBeDisabled();

  await page.unroute(endpoint);
  await card.getByRole('button', { name: 'Retry' }).click();
  await expect(card.getByText('Structure', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Refresh this analysis' })).toBeEnabled();
});

test('grammar cache is shared across members and refresh handles 503 retry and 409 conflict', async ({
  browser,
  page: signInPageA,
}, testInfo) => {
  // Dedicated isolated article with a unique sentence token so parallel browser workers never
  // contend on the site-wide cache row or the OpenAI double's per-sentence call counter.
  const token = randomUUID().slice(0, 8);
  const article = await seedCustomArticle({
    title: `Orbital sensor trials ${token}`,
    paragraphs: [
      [
        `Engineers calibrated module ${token} before testing the solar array.`,
        'The team verified every reading on the ground.',
      ],
    ],
  });

  const pageA = await memberOnArticle(
    signInPageA,
    'grammar-cache-a',
    testInfo,
    article.id,
    article.title,
  );
  const contextB = await browser.newContext();
  try {
    const signInPageB = await contextB.newPage();
    const pageB = await memberOnArticle(
      signInPageB,
      'grammar-cache-b',
      testInfo,
      article.id,
      article.title,
    );

    const grammarPath = `/api/articles/${article.id}/sentences/0/grammar`;
    const isGrammarPost = (url: string) => new URL(url).pathname === grammarPath;
    const isRefreshPost = (url: string) =>
      new URL(url).pathname.startsWith(`${grammarPath}/`) &&
      new URL(url).pathname.endsWith('/refresh');

    const cardA = pageA.getByRole('region', { name: 'Grammar of sentence 1' });
    const cardB = pageB.getByRole('region', { name: 'Grammar of sentence 1' });

    // First member creates the cached analysis (201) on the first AI call.
    const created = pageA.waitForResponse((response) => isGrammarPost(response.url()));
    await pageA.getByRole('button', { name: 'Analyze sentence 1', exact: true }).click();
    expect((await created).status()).toBe(201);
    await expect(cardA.getByText('这是该英文句子的自然中文翻译。')).toBeVisible();

    // Closing and reopening hits the server cache (200) without calling OpenAI a second time
    // (a second AI call would have produced the v2 translation).
    await cardA.getByRole('button', { name: 'Close this analysis' }).click();
    await expect(cardA).toHaveCount(0);
    const cachedA = pageA.waitForResponse((response) => isGrammarPost(response.url()));
    await pageA.getByRole('button', { name: 'Analyze sentence 1', exact: true }).click();
    expect((await cachedA).status()).toBe(200);
    await expect(cardA.getByText('这是该英文句子的自然中文翻译。')).toBeVisible();

    // A second invited member opening the same sentence also gets a 200 cache hit with the same data.
    const cachedB = pageB.waitForResponse((response) => isGrammarPost(response.url()));
    await pageB.getByRole('button', { name: 'Analyze sentence 1', exact: true }).click();
    expect((await cachedB).status()).toBe(200);
    await expect(cardB.getByText('这是该英文句子的自然中文翻译。')).toBeVisible();

    // Member A refreshes (200) and gets the updated v2 analysis.
    const refreshedA = pageA.waitForResponse((response) => isRefreshPost(response.url()));
    await cardA.getByRole('button', { name: 'Refresh this analysis' }).click();
    expect((await refreshedA).status()).toBe(200);
    await expect(cardA.getByText('这是该英文句子的自然中文翻译（已刷新第 2 版）。')).toBeVisible();

    // Member B still holds the v1 analysisId; clicking Refresh triggers a real 409 CONFLICT,
    // automatically reloads the latest cached v2 analysis, and shows the update toast.
    const conflictB = pageB.waitForResponse((response) => isRefreshPost(response.url()));
    const reloadedB = pageB.waitForResponse((response) => isGrammarPost(response.url()));
    await cardB.getByRole('button', { name: 'Refresh this analysis' }).click();
    expect((await conflictB).status()).toBe(409);
    expect((await reloadedB).status()).toBe(200);
    await expect(pageB.getByText('This analysis was just updated.')).toBeVisible();
    await expect(cardB.getByText('这是该英文句子的自然中文翻译（已刷新第 2 版）。')).toBeVisible();

    // Refresh failure (503) keeps the existing v2 analysis visible and shows a retryable toast;
    // clicking Retry succeeds (200) with v3 and Member B sees v3 on reopen.
    const refreshGlob = `**/api/articles/${article.id}/sentences/0/grammar/*/refresh`;
    await failRequests(pageA, refreshGlob, UNAVAILABLE);
    await cardA.getByRole('button', { name: 'Refresh this analysis' }).click();
    await expect(pageA.getByText("Couldn't refresh the analysis.")).toBeVisible();
    await expect(cardA.getByText('这是该英文句子的自然中文翻译（已刷新第 2 版）。')).toBeVisible();

    await pageA.unroute(refreshGlob);
    const retriedA = pageA.waitForResponse((response) => isRefreshPost(response.url()));
    await pageA.getByRole('button', { name: 'Retry' }).click();
    expect((await retriedA).status()).toBe(200);
    await expect(cardA.getByText('这是该英文句子的自然中文翻译（已刷新第 3 版）。')).toBeVisible();

    await cardB.getByRole('button', { name: 'Close this analysis' }).click();
    await expect(cardB).toHaveCount(0);
    const latestB = pageB.waitForResponse((response) => isGrammarPost(response.url()));
    await pageB.getByRole('button', { name: 'Analyze sentence 1', exact: true }).click();
    expect((await latestB).status()).toBe(200);
    await expect(cardB.getByText('这是该英文句子的自然中文翻译（已刷新第 3 版）。')).toBeVisible();
  } finally {
    await contextB.close();
  }
});
