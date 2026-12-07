import {
  expect as baseExpect,
  test,
  type Page,
  type Response,
  type TestInfo,
} from '@playwright/test';
import { clearSentenceGrammar, DEMO_ARTICLES, seedDemoArticles } from './support/articles.ts';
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

// Distinct existing demo articles per browser project so parallel workers never contend on the
// site-wide grammar cache row or the OpenAI double's per-sentence call counter, while keeping the
// shared articles table fixed at the 23 demo articles.
const CACHE_ARTICLES: Record<string, (typeof DEMO_ARTICLES)[number]> = {
  'android-chromium': DEMO_ARTICLES[1],
  'iphone-webkit': DEMO_ARTICLES[2],
};

const KEYBOARD_ARTICLES: Record<string, (typeof DEMO_ARTICLES)[number]> = {
  'android-chromium': DEMO_ARTICLES[3],
  'iphone-webkit': DEMO_ARTICLES[4],
};

function articleForProject(
  table: Record<string, (typeof DEMO_ARTICLES)[number]>,
  projectName: string,
) {
  const article = table[projectName];
  if (!article) {
    throw new Error(`No dedicated demo article configured for project "${projectName}".`);
  }
  return article;
}

function cacheArticleFor(projectName: string) {
  return articleForProject(CACHE_ARTICLES, projectName);
}

function keyboardArticleFor(projectName: string) {
  return articleForProject(KEYBOARD_ARTICLES, projectName);
}

async function translationOf(response: Response): Promise<string> {
  const body = (await response.json()) as { data: { translationZh: string } };
  return body.data.translationZh;
}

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
  const article = cacheArticleFor(testInfo.project.name);
  await clearSentenceGrammar(article.id, 0);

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
    const createdResponse = await created;
    expect(createdResponse.status()).toBe(201);
    const v1 = await translationOf(createdResponse);
    expect(v1.length).toBeGreaterThan(0);
    await expect(cardA.getByText(v1, { exact: true })).toBeVisible();

    // Closing and reopening hits the server cache (200) without calling OpenAI a second time
    // (a second AI call would have produced a different translation).
    await cardA.getByRole('button', { name: 'Close this analysis' }).click();
    await expect(cardA).toHaveCount(0);
    const cachedA = pageA.waitForResponse((response) => isGrammarPost(response.url()));
    await pageA.getByRole('button', { name: 'Analyze sentence 1', exact: true }).click();
    const cachedAResponse = await cachedA;
    expect(cachedAResponse.status()).toBe(200);
    expect(await translationOf(cachedAResponse)).toBe(v1);
    await expect(cardA.getByText(v1, { exact: true })).toBeVisible();

    // A second invited member opening the same sentence also gets a 200 cache hit with v1.
    const cachedB = pageB.waitForResponse((response) => isGrammarPost(response.url()));
    await pageB.getByRole('button', { name: 'Analyze sentence 1', exact: true }).click();
    const cachedBResponse = await cachedB;
    expect(cachedBResponse.status()).toBe(200);
    expect(await translationOf(cachedBResponse)).toBe(v1);
    await expect(cardB.getByText(v1, { exact: true })).toBeVisible();

    // Member A refreshes (200) and gets an updated v2 analysis.
    const refreshedA = pageA.waitForResponse((response) => isRefreshPost(response.url()));
    await cardA.getByRole('button', { name: 'Refresh this analysis' }).click();
    const refreshedAResponse = await refreshedA;
    expect(refreshedAResponse.status()).toBe(200);
    const v2 = await translationOf(refreshedAResponse);
    expect(v2).not.toBe(v1);
    await expect(cardA.getByText(v2, { exact: true })).toBeVisible();

    // Member B still holds the v1 analysisId; clicking Refresh triggers a real 409 CONFLICT,
    // automatically reloads the latest cached v2 analysis, and shows the update toast.
    const conflictB = pageB.waitForResponse((response) => isRefreshPost(response.url()));
    const reloadedB = pageB.waitForResponse((response) => isGrammarPost(response.url()));
    await cardB.getByRole('button', { name: 'Refresh this analysis' }).click();
    expect((await conflictB).status()).toBe(409);
    const reloadedBResponse = await reloadedB;
    expect(reloadedBResponse.status()).toBe(200);
    expect(await translationOf(reloadedBResponse)).toBe(v2);
    await expect(pageB.getByText('This analysis was just updated.')).toBeVisible();
    await expect(cardB.getByText(v2, { exact: true })).toBeVisible();

    // Refresh failure (503) keeps the existing v2 analysis visible and shows a retryable toast;
    // clicking Retry succeeds (200) with v3 and Member B sees v3 on reopen.
    const refreshGlob = `**/api/articles/${article.id}/sentences/0/grammar/*/refresh`;
    await failRequests(pageA, refreshGlob, UNAVAILABLE);
    await cardA.getByRole('button', { name: 'Refresh this analysis' }).click();
    await expect(pageA.getByText("Couldn't refresh the analysis.")).toBeVisible();
    await expect(cardA.getByText(v2, { exact: true })).toBeVisible();

    await pageA.unroute(refreshGlob);
    const retriedA = pageA.waitForResponse((response) => isRefreshPost(response.url()));
    await pageA.getByRole('button', { name: 'Retry' }).click();
    const retriedAResponse = await retriedA;
    expect(retriedAResponse.status()).toBe(200);
    const v3 = await translationOf(retriedAResponse);
    expect(v3).not.toBe(v1);
    expect(v3).not.toBe(v2);
    await expect(cardA.getByText(v3, { exact: true })).toBeVisible();

    await cardB.getByRole('button', { name: 'Close this analysis' }).click();
    await expect(cardB).toHaveCount(0);
    const latestB = pageB.waitForResponse((response) => isGrammarPost(response.url()));
    await pageB.getByRole('button', { name: 'Analyze sentence 1', exact: true }).click();
    const latestBResponse = await latestB;
    expect(latestBResponse.status()).toBe(200);
    expect(await translationOf(latestBResponse)).toBe(v3);
    await expect(cardB.getByText(v3, { exact: true })).toBeVisible();
  } finally {
    await contextB.close();
  }
});

test('keyboard shortcuts open grammar, refresh, run nested lookup and restore focus', async ({
  page: signInPage,
}, testInfo) => {
  const article = keyboardArticleFor(testInfo.project.name);
  await clearSentenceGrammar(article.id, 1);

  const page = await memberOnArticle(
    signInPage,
    'grammar-keyboard',
    testInfo,
    article.id,
    article.title,
  );

  // Move to sentence 2 and press a to open its Sentence grammar card without a mouse.
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('[data-sentence-row="1"][data-active]')).toBeVisible();

  const grammarPath = `/api/articles/${article.id}/sentences/1/grammar`;
  const created = page.waitForResponse(
    (response) => new URL(response.url()).pathname === grammarPath,
  );
  await page.keyboard.press('a');
  const createdResponse = await created;
  expect(createdResponse.status()).toBe(201);
  const v1 = await translationOf(createdResponse);

  const card = page.getByRole('region', { name: 'Grammar of sentence 2' });
  await expect(card.getByText('Sentence grammar')).toBeVisible();
  await expect(card.getByText(v1, { exact: true })).toBeVisible();
  // Opening grammar adds no extra visible Select words button inside the card.
  await expect(card.getByRole('button', { name: 'Select words for lookup' })).toHaveCount(0);

  // Pressing r refreshes the sentence grammar analysis.
  const refreshed = page.waitForResponse((response) => {
    const pathname = new URL(response.url()).pathname;
    return pathname.startsWith(`${grammarPath}/`) && pathname.endsWith('/refresh');
  });
  await page.keyboard.press('r');
  const refreshedResponse = await refreshed;
  expect(refreshedResponse.status()).toBe(200);
  const v2 = await translationOf(refreshedResponse);
  expect(v2).not.toBe(v1);
  await expect(card.getByText(v2, { exact: true })).toBeVisible();

  // Pressing w opens Select words without adding visible buttons to the grammar card, and Enter
  // pushes a nested lookup layer above the grammar card.
  await page.keyboard.press('w');
  const tool = page.getByRole('dialog', { name: 'Select words' });
  await expect(tool).toBeVisible();
  await expect(card.getByRole('button', { name: 'Select words for lookup' })).toHaveCount(0);
  await tool.getByRole('combobox', { name: 'From' }).press('Enter');

  const grammarLayer = page.locator('[data-grammar-layer]');
  const lookupLayer = page.locator('[data-lookup-layer]');
  await expect(lookupLayer).toHaveCount(1);
  await expect(grammarLayer).toHaveAttribute('inert', '');

  // Escape closes the nested lookup first, then closes the grammar card and restores focus to
  // Analyze sentence 2.
  await page.keyboard.press('Escape');
  await expect(lookupLayer).toHaveCount(0);
  await expect(grammarLayer).not.toHaveAttribute('inert');
  await expect(card).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Analyze sentence 2', exact: true })).toBeFocused();
});
