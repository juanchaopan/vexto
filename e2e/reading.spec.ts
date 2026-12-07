import { expect as baseExpect, test, type Page, type TestInfo } from '@playwright/test';
import { formatFullDateTime } from '../src/lib/format/time-text.ts';
import {
  DEMO_ARTICLES,
  IMPORTED_DEMO_ARTICLE,
  lengthText,
  seedDemoArticles,
  seedDemoVisits,
} from './support/articles.ts';
import { ensureClerkUser, signInAndOpen, testEmail } from './support/clerk.ts';
import { inviteMember } from './support/members.ts';

// The article list, the reader and the player (.docs/design/screens.md, Articles and 阅读页和
// 播放器) against the fixed demo articles: the list newest first with the member's own visits,
// the search and the Source filter, opening an article, playing it with the sentence highlight
// following the audio, the speed, a continuous play moving on to the next article, and an article
// that no longer exists.

// Signing in through Clerk takes a good part of the default 30 seconds before a test starts its
// own steps, and with both browsers running side by side in the container a request to the
// built application can take several seconds. The tests of this file run one after another in
// one worker per browser, so they leave the other workers room for the other files' tests.
test.describe.configure({ mode: 'default', timeout: 120_000 });
const expect = baseExpect.configure({ timeout: 20_000 });

test.beforeAll(async () => {
  test.setTimeout(120_000);
  await seedDemoArticles();
});

const newest = DEMO_ARTICLES[0];
const second = DEMO_ARTICLES[1];
const imported = IMPORTED_DEMO_ARTICLE;

/** A signed-in member who accepted the terms, with the demo visits, on the Articles screen. */
async function memberOnArticles(signInPage: Page, role: string, testInfo: TestInfo) {
  const email = testEmail(role, testInfo);
  await ensureClerkUser(email);
  await inviteMember(email);
  await seedDemoVisits(email);
  await signInPage.goto('/sign-in');
  const page = await signInAndOpen(signInPage, email, '/license');
  const accepted = await page.request.post('/api/terms/acceptance', { data: { version: 1 } });
  expect(accepted.status()).toBe(200);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Articles', level: 1 })).toBeVisible();
  return page;
}

const card = (page: Page, title: string) => page.locator('article').filter({ hasText: title });

const cardTitle = (page: Page, title: string) =>
  card(page, title).getByRole('button', { name: title, exact: true });

const playerOf = (page: Page) => page.getByRole('region', { name: 'Article player' });

/**
 * Checks that every visible button in the player bar meets the 44×44 touch-target minimum, all
 * controls sit left-to-right on one horizontal line inside the bar without overflowing the
 * viewport, the slider keeps usable width, and the progress counter stays visible inside the track.
 */
async function expectPlayerSingleLineLayout(page: Page, { queued }: { queued: boolean }) {
  const bar = playerOf(page);
  await expect(bar).toBeVisible();
  const layout = await bar.evaluate((section) => {
    const box = (element: Element | null) => {
      if (!element) {
        return null;
      }
      const rect = element.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
        centerY: rect.top + rect.height / 2,
      };
    };
    const barRect = section.getBoundingClientRect();
    const buttons = Array.from(section.querySelectorAll('button')).map((button) => {
      const rect = button.getBoundingClientRect();
      return {
        label: button.getAttribute('aria-label') ?? button.textContent?.trim() ?? '',
        width: rect.width,
        height: rect.height,
        left: rect.left,
        right: rect.right,
        centerY: rect.top + rect.height / 2,
      };
    });
    const slider = section.querySelector<HTMLInputElement>(
      'input[type="range"][aria-label="Article progress"]',
    );
    const metaSpans = slider?.previousElementSibling?.querySelectorAll('span');
    const titleSpan = metaSpans?.[0] ?? null;
    const counterSpan = metaSpans?.[1] ?? null;
    return {
      docOverflow: document.documentElement.scrollWidth > window.innerWidth,
      barOverflow: section.scrollWidth > section.clientWidth,
      barRect: { left: barRect.left, right: barRect.right },
      buttons,
      play: box(
        section.querySelector(
          'button[aria-label="Play article"], button[aria-label="Pause article"], button[aria-label="Resume article"]',
        ),
      ),
      previous: box(section.querySelector('button[aria-label="Previous sentence"]')),
      slider: box(slider),
      next: box(section.querySelector('button[aria-label="Next sentence"]')),
      speed: box(section.querySelector('button[aria-label^="Playback speed,"]')),
      nextArticle: box(section.querySelector('button[aria-label="Next article"]')),
      title: titleSpan
        ? {
            truncated: titleSpan.scrollWidth > titleSpan.clientWidth,
          }
        : null,
      counter: counterSpan
        ? {
            ...box(counterSpan)!,
            text: counterSpan.textContent?.trim() ?? '',
            overflow: counterSpan.scrollWidth > counterSpan.clientWidth + 1,
          }
        : null,
    };
  });
  expect(layout.docOverflow).toBe(false);
  expect(layout.barOverflow).toBe(false);
  expect(layout.buttons).toHaveLength(queued ? 5 : 4);
  const firstCenterY = layout.buttons[0].centerY;
  for (const button of layout.buttons) {
    expect(button.width, `${button.label} width`).toBeGreaterThanOrEqual(44);
    expect(button.height, `${button.label} height`).toBeGreaterThanOrEqual(44);
    expect(button.left, `${button.label} left`).toBeGreaterThanOrEqual(layout.barRect.left - 0.5);
    expect(button.right, `${button.label} right`).toBeLessThanOrEqual(layout.barRect.right + 0.5);
    expect(
      Math.abs(button.centerY - firstCenterY),
      `${button.label} single line`,
    ).toBeLessThanOrEqual(2);
  }

  expect(layout.play).not.toBeNull();
  expect(layout.previous).not.toBeNull();
  expect(layout.slider).not.toBeNull();
  expect(layout.next).not.toBeNull();
  expect(layout.speed).not.toBeNull();
  expect(layout.play!.right).toBeLessThanOrEqual(layout.previous!.left + 0.5);
  expect(layout.previous!.right).toBeLessThanOrEqual(layout.slider!.left + 0.5);
  expect(layout.slider!.width, 'Article progress slider width').toBeGreaterThanOrEqual(100);
  expect(layout.slider!.right).toBeLessThanOrEqual(layout.next!.left + 0.5);
  expect(layout.next!.right).toBeLessThanOrEqual(layout.speed!.left + 0.5);
  if (queued) {
    expect(layout.nextArticle).not.toBeNull();
    expect(layout.speed!.right).toBeLessThanOrEqual(layout.nextArticle!.left + 0.5);
  } else {
    expect(layout.nextArticle).toBeNull();
  }

  expect(layout.title?.truncated).toBe(true);
  expect(layout.counter).not.toBeNull();
  expect(layout.counter!.text).toMatch(/^· \d+\/\d+$/);
  expect(layout.counter!.width).toBeGreaterThan(0);
  expect(layout.counter!.overflow).toBe(false);
  expect(layout.counter!.left).toBeGreaterThanOrEqual(layout.slider!.left - 0.5);
  expect(layout.counter!.right).toBeLessThanOrEqual(layout.slider!.right + 0.5);
  expect(layout.counter!.right).toBeLessThanOrEqual(layout.next!.left + 0.5);
}

/**
 * Waits until the article plays. A browser that refuses to start audio without a tap shows Tap
 * to continue, which is pressed as a person would.
 */
async function expectPlaying(page: Page) {
  const pause = playerOf(page).getByRole('button', { name: 'Pause article' });
  const tap = playerOf(page).getByRole('button', { name: 'Tap to continue' });
  await expect(pause.or(tap)).toBeVisible();
  if (await tap.isVisible()) {
    await tap.click();
  }
  await expect(pause).toBeVisible();
}

test('a member browses the list, reads an article and plays it', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberOnArticles(signInPage, 'reader', testInfo);

  await expect(page.getByText(/^\d+ articles$/)).toBeVisible();
  const first = page.locator('article').first();
  await expect(first.getByRole('button', { name: newest.title, exact: true })).toBeVisible();
  await expect(first.getByText(newest.paragraphs[0][0])).toBeVisible();
  await expect(first.getByText(/^Collected Nov 22(, 2026)?, 09:04$/)).toBeVisible();
  await expect(first.getByText(/^Last visited Nov 22(, 2026)?, 09:40$/)).toBeVisible();
  await expect(card(page, second.title).getByText(/Last visited/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Load more' })).toBeVisible();

  const search = page.getByRole('textbox', { name: 'Search article text' });
  await search.fill('satellites');
  await search.press('Enter');
  await expect(card(page, 'Small satellites test a folding antenna in orbit')).toBeVisible();
  await expect(
    card(page, 'Robotic arm practices refueling a satellite on the ground'),
  ).toBeVisible();
  await expect(page.getByText('2 articles')).toBeVisible();
  await expect(page.getByText('All loaded')).toBeVisible();

  await search.fill('');
  await search.press('Enter');
  await expect(page.getByText(/^\d+ articles$/)).not.toHaveText('2 articles');
  await page.getByRole('button', { name: 'Filter Source' }).click();
  await page.getByRole('checkbox', { name: 'NIST News' }).check();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByRole('button', { name: 'Filter Source, NIST News' })).toBeVisible();
  await expect(page.getByText('5 articles')).toBeVisible();
  await expect(page.locator('article').filter({ hasNotText: 'NIST News' })).toHaveCount(0);

  const article = DEMO_ARTICLES.find((one) => one.feed === 'nist-news')!;
  await cardTitle(page, article.title).click();
  await expect(page).toHaveURL(new RegExp(`/articles/${article.id}$`));
  await expect(page.getByRole('heading', { name: article.title, level: 1 })).toBeVisible();
  await expect(page.getByText(lengthText(article))).toBeVisible();
  await expect(page.getByRole('link', { name: 'Original' })).toBeVisible();

  const playback = page.waitForResponse(
    (response) => response.url().endsWith('/api/media/playback') && response.status() === 200,
  );
  await page.getByRole('button', { name: 'Play article' }).first().click();
  await playback;
  await expectPlaying(page);
  await expect(page.locator('[data-sentence-row][data-active]')).toHaveCount(1);

  // Choosing a speed closes the panel at once, so the choice is a press, not a checked state.
  await page.getByRole('button', { name: 'Playback speed, 1×' }).click();
  await page.getByRole('radio', { name: '1.5×' }).click();
  await expect(page.getByRole('button', { name: 'Playback speed, 1.5×' })).toBeVisible();

  await page.getByRole('button', { name: 'Articles', exact: true }).first().click();
  await expect(page).toHaveURL(/\/$/);
  await expect(card(page, article.title).getByText(/Last visited/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Filter Source, NIST News' })).toBeVisible();
});

test('a continuous play opens the next article through the list', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberOnArticles(signInPage, 'listener', testInfo);

  await page.getByRole('button', { name: 'Play all articles' }).click();
  await expect(page).toHaveURL(new RegExp(`/articles/${newest.id}$`));
  await expectPlaying(page);
  await playerOf(page).getByRole('button', { name: 'Next article' }).click();

  await expect(page).toHaveURL(new RegExp(`/articles/${second.id}$`));
  await expect(page.getByRole('heading', { name: second.title, level: 1 })).toBeVisible();
  await expectPlaying(page);
});

test('unified sentence playback and keyboard shortcuts work in the reader', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberOnArticles(signInPage, 'keyboard-reader', testInfo);
  await cardTitle(page, newest.title).click();
  await expect(page).toHaveURL(new RegExp(`/articles/${newest.id}$`));
  await expect(page.getByRole('heading', { name: newest.title, level: 1 })).toBeVisible();

  // Clicking a middle sentence button starts continuous playback from that sentence.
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
  await expect(page.locator('[data-sentence-row="2"][data-active]')).toBeVisible();
  await expect(playerOf(page).getByText(`${newest.title} · 3/10`)).toBeVisible();

  // Clicking the active sentence's pause button pauses in place while keeping its highlight.
  await pauseSentence3.click();
  await expect(
    page.getByRole('button', { name: 'Resume from sentence 3', exact: true }),
  ).toBeVisible();
  await expect(playerOf(page).getByRole('button', { name: 'Resume article' })).toBeVisible();
  await expect(page.locator('[data-sentence-row="2"][data-active]')).toBeVisible();

  // Clicking Resume article resumes from sentence 3.
  await playerOf(page).getByRole('button', { name: 'Resume article' }).click();
  await expect(pauseSentence3).toBeVisible();

  // Space toggles play/pause without restarting an earlier sentence even when focused on another
  // sentence play button.
  await page.locator('[data-sentence-play="0"]').focus();
  await page.keyboard.press('Space');
  await expect(playerOf(page).getByRole('button', { name: 'Resume article' })).toBeVisible();
  await expect(page.locator('[data-sentence-row="2"][data-active]')).toBeVisible();

  // ArrowDown and ArrowUp step sentences while paused without starting playback.
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('[data-sentence-row="3"][data-active]')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Resume from sentence 4', exact: true }),
  ).toBeVisible();
  await expect(playerOf(page).getByRole('button', { name: 'Resume article' })).toBeVisible();

  await page.keyboard.press('ArrowUp');
  await expect(page.locator('[data-sentence-row="2"][data-active]')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Resume from sentence 3', exact: true }),
  ).toBeVisible();

  // Space resumes playback from sentence 3, and ArrowDown/ArrowUp step while playing.
  await page.keyboard.press('Space');
  await expect(pauseSentence3).toBeVisible();

  await page.keyboard.press('ArrowDown');
  await expect(
    page.getByRole('button', { name: 'Pause article at sentence 4', exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-sentence-row="3"][data-active]')).toBeVisible();

  await page.keyboard.press('ArrowUp');
  await expect(pauseSentence3).toBeVisible();
  await expect(page.locator('[data-sentence-row="2"][data-active]')).toBeVisible();
});

test('desktop keyboard shortcuts control Articles filters, navigation, playback and Reader controls', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberOnArticles(signInPage, 'keyboard-articles-reader', testInfo);
  await expect(cardTitle(page, newest.title)).toBeVisible();

  // Articles: / focuses search and Escape blurs it.
  const search = page.getByRole('textbox', { name: 'Search article text' });
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).not.toBeFocused();

  // Articles: f, c and s open Source, Category and Sort popovers; Escape closes each one.
  await page.keyboard.press('f');
  await expect(page.getByRole('dialog', { name: 'Source' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Source' })).toHaveCount(0);

  await page.keyboard.press('c');
  await expect(page.getByRole('dialog', { name: 'Category' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Category' })).toHaveCount(0);

  await page.keyboard.press('s');
  await expect(page.getByRole('dialog', { name: 'Sort' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Sort' })).toHaveCount(0);

  // Articles: ArrowDown moves between cards and Enter opens the focused article in the Reader.
  await page.keyboard.press('ArrowDown');
  await expect(cardTitle(page, newest.title)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(cardTitle(page, second.title)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/articles/${second.id}$`));
  await expect(page.getByRole('heading', { name: second.title, level: 1 })).toBeVisible();

  // Reader: Space toggles play/pause, ArrowDown/ArrowUp step sentences, [ / ] adjust speed,
  // s opens the Speed popover, and b returns to Articles preserving state and focus.
  const playback = page.waitForResponse(
    (response) => response.url().endsWith('/api/media/playback') && response.status() === 200,
  );
  await page.keyboard.press('Space');
  await playback;
  await expectPlaying(page);
  await expect(page.locator('[data-sentence-row="0"][data-active]')).toBeVisible();

  await page.keyboard.press('Space');
  await expect(playerOf(page).getByRole('button', { name: 'Resume article' })).toBeVisible();

  await page.keyboard.press('ArrowDown');
  await expect(page.locator('[data-sentence-row="1"][data-active]')).toBeVisible();
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('[data-sentence-row="0"][data-active]')).toBeVisible();

  await page.keyboard.press(']');
  await expect(page.getByRole('button', { name: 'Playback speed, 1.25×' })).toBeVisible();
  await page.keyboard.press('[');
  await expect(page.getByRole('button', { name: 'Playback speed, 1×' })).toBeVisible();

  await page.keyboard.press('s');
  await expect(page.getByRole('dialog', { name: 'Playback speed' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Playback speed' })).toHaveCount(0);

  await page.keyboard.press('b');
  await expect(page).toHaveURL(/\/$/);
  await expect(cardTitle(page, second.title)).toBeFocused();

  // Articles: p plays from the focused article, and plays all from the top when focus is outside
  // any card.
  await page.keyboard.press('p');
  await expect(page).toHaveURL(new RegExp(`/articles/${second.id}$`));
  await expectPlaying(page);
  await expect(playerOf(page).getByRole('button', { name: 'Next article' })).toBeVisible();

  await page.keyboard.press('b');
  await expect(page).toHaveURL(/\/$/);
  await expect(cardTitle(page, newest.title)).toBeVisible();

  await page.keyboard.press('s');
  await expect(page.getByRole('dialog', { name: 'Sort' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Sort' })).toBeHidden();
  await page.keyboard.press('p');
  await expect(page).toHaveURL(new RegExp(`/articles/${newest.id}$`));
  await expectPlaying(page);
});

test('player previous and next sentence buttons navigate sentences and advance a queue', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberOnArticles(signInPage, 'sentence-nav', testInfo);
  await page.setViewportSize({ width: 390, height: 844 });
  await cardTitle(page, newest.title).click();
  await expect(page).toHaveURL(new RegExp(`/articles/${newest.id}$`));
  await expect(page.getByRole('heading', { name: newest.title, level: 1 })).toBeVisible();

  const bar = playerOf(page);
  const previousButton = bar.getByRole('button', { name: 'Previous sentence' });
  const nextButton = bar.getByRole('button', { name: 'Next sentence' });
  const slider = bar.getByRole('slider', { name: 'Article progress' });

  // At sentence 1 without a queue, Previous is disabled, Next is enabled, and every player button
  // fits on a single line at 390px with >= 44×44 touch targets.
  await expect(previousButton).toBeDisabled();
  await expect(nextButton).toBeEnabled();
  await expect(bar.getByText(`${newest.title} · 1/10`)).toBeVisible();
  await expect(slider).toHaveValue('0');
  await expect(page.locator('[data-sentence-row][data-active]')).toHaveCount(0);
  await expectPlayerSingleLineLayout(page, { queued: false });

  // Clicking Next and Previous while unplayed or paused updates sentence highlight, progress text,
  // and slider without starting playback.
  await nextButton.click();
  await expect(bar.getByText(`${newest.title} · 2/10`)).toBeVisible();
  await expect(slider).toHaveValue('1');
  await expect(page.locator('[data-sentence-row="1"][data-active]')).toBeVisible();
  await expect(previousButton).toBeEnabled();
  await expect(nextButton).toBeEnabled();
  await expect(bar.getByRole('button', { name: 'Resume article' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Resume from sentence 2', exact: true }),
  ).toBeVisible();

  await nextButton.click();
  await expect(bar.getByText(`${newest.title} · 3/10`)).toBeVisible();
  await expect(slider).toHaveValue('2');
  await expect(page.locator('[data-sentence-row="2"][data-active]')).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Resume article' })).toBeVisible();

  await previousButton.click();
  await expect(bar.getByText(`${newest.title} · 2/10`)).toBeVisible();
  await expect(slider).toHaveValue('1');
  await expect(page.locator('[data-sentence-row="1"][data-active]')).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Resume article' })).toBeVisible();

  await previousButton.click();
  await expect(bar.getByText(`${newest.title} · 1/10`)).toBeVisible();
  await expect(slider).toHaveValue('0');
  await expect(page.locator('[data-sentence-row="0"][data-active]')).toBeVisible();
  await expect(previousButton).toBeDisabled();
  await expect(bar.getByRole('button', { name: 'Resume article' })).toBeVisible();

  // While playing, Next and Previous step to the target sentence and keep playing.
  const playback = page.waitForResponse(
    (response) => response.url().endsWith('/api/media/playback') && response.status() === 200,
  );
  await bar.getByRole('button', { name: 'Resume article' }).click();
  await playback;
  await expectPlaying(page);

  await nextButton.click();
  await expect(bar.getByText(`${newest.title} · 2/10`)).toBeVisible();
  await expect(slider).toHaveValue('1');
  await expect(page.locator('[data-sentence-row="1"][data-active]')).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Pause article' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Pause article at sentence 2', exact: true }),
  ).toBeVisible();
  await expect(previousButton).toBeEnabled();

  await previousButton.click();
  await expect(bar.getByText(`${newest.title} · 1/10`)).toBeVisible();
  await expect(slider).toHaveValue('0');
  await expect(page.locator('[data-sentence-row="0"][data-active]')).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Pause article' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Pause article at sentence 1', exact: true }),
  ).toBeVisible();
  await expect(previousButton).toBeDisabled();

  // Without a queue, seeking or stepping to the last sentence disables Next while keeping Previous
  // enabled.
  await bar.getByRole('button', { name: 'Pause article' }).click();
  await expect(bar.getByRole('button', { name: 'Resume article' })).toBeVisible();
  await slider.fill('9');
  await expect(bar.getByText(`${newest.title} · 10/10`)).toBeVisible();
  await expect(slider).toHaveValue('9');
  await expect(page.locator('[data-sentence-row="9"][data-active]')).toBeVisible();
  await expect(previousButton).toBeEnabled();
  await expect(nextButton).toBeDisabled();

  await previousButton.click();
  await expect(bar.getByText(`${newest.title} · 9/10`)).toBeVisible();
  await expect(nextButton).toBeEnabled();
  await nextButton.click();
  await expect(bar.getByText(`${newest.title} · 10/10`)).toBeVisible();
  await expect(nextButton).toBeDisabled();

  // With a continuous play queue, reaching the last sentence keeps Next enabled, and clicking it
  // advances to the next queued article.
  await page.getByRole('button', { name: 'Articles', exact: true }).first().click();
  await expect(page).toHaveURL(/\/$/);
  await page.getByRole('button', { name: 'Play all articles' }).click();
  await expect(page).toHaveURL(new RegExp(`/articles/${newest.id}$`));
  await expectPlaying(page);
  await expect(bar.getByRole('button', { name: 'Next article' })).toBeVisible();
  await expectPlayerSingleLineLayout(page, { queued: true });

  await bar.getByRole('button', { name: 'Pause article' }).click();
  await expect(bar.getByRole('button', { name: 'Resume article' })).toBeVisible();
  await slider.fill('9');
  await expect(bar.getByText(`${newest.title} · 10/10`)).toBeVisible();
  await expect(slider).toHaveValue('9');
  await expect(previousButton).toBeEnabled();
  await expect(nextButton).toBeEnabled();

  await nextButton.click();
  await expect(page).toHaveURL(new RegExp(`/articles/${second.id}$`));
  await expect(page.getByRole('heading', { name: second.title, level: 1 })).toBeVisible();
  await expectPlaying(page);
});

test('an article that no longer exists sends the member back to the list', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberOnArticles(signInPage, 'late-reader', testInfo);

  await page.goto('/articles/0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d', { waitUntil: 'commit' });

  await expect(page.getByText('This article is no longer available.')).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { name: 'Articles', level: 1 })).toBeVisible();
});

test('an imported article without an original url plays, looks up words, and omits the Original link', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberOnArticles(signInPage, 'imported-reader', testInfo);

  const search = page.getByRole('textbox', { name: 'Search article text' });
  await search.fill('cookbooks');
  await search.press('Enter');
  await expect(page.getByText('1 article')).toBeVisible();
  await expect(card(page, imported.title)).toBeVisible();
  await cardTitle(page, imported.title).click();

  await expect(page).toHaveURL(new RegExp(`/articles/${imported.id}$`));
  await expect(page.getByRole('heading', { name: imported.title, level: 1 })).toBeVisible();
  await expect(page.getByText(lengthText(imported))).toBeVisible();

  await expect(page.locator('[data-sentence-row]')).toHaveCount(4);
  await expect(page.locator('[data-sentence-row="1"]')).toContainText('Dr. M. A. Carter');
  await expect(page.locator('[data-sentence-row="2"]')).toContainText(
    'Early cookbooks explained each appliance step by step;',
  );
  await expect(page.locator('[data-sentence-row="3"]')).toContainText(
    'readers could adapt older family dishes to modern ovens without guesswork.',
  );

  const playback = page.waitForResponse(
    (response) => response.url().endsWith('/api/media/playback') && response.status() === 200,
  );
  await page.getByRole('button', { name: 'Play article' }).first().click();
  await playback;
  await expectPlaying(page);
  await expect(page.locator('[data-sentence-row="0"][data-active]')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Pause article at sentence 1', exact: true }),
  ).toBeVisible();
  await expect(playerOf(page).getByText(`${imported.title} · 1/4`)).toBeVisible();

  await playerOf(page).getByRole('button', { name: 'Pause article' }).click();
  await expect(playerOf(page).getByRole('button', { name: 'Resume article' })).toBeVisible();
  await playerOf(page).getByRole('button', { name: 'Next sentence' }).click();
  await expect(page.locator('[data-sentence-row="1"][data-active]')).toBeVisible();
  await expect(playerOf(page).getByText(`${imported.title} · 2/4`)).toBeVisible();

  await page.locator('[data-sentence="1"] span', { hasText: /^resilient$/ }).click();
  const explanation = page.getByRole('region', { name: 'Explanation of resilient' });
  await expect(explanation.getByRole('heading', { name: 'resilient', level: 2 })).toBeVisible();
  await expect(explanation.getByText('adjective')).toBeVisible();
  await expect(explanation.getByText('有韧性的；经得起损耗的')).toBeVisible();
  await expect(explanation.getByText('1 / 2')).toBeVisible();
  await explanation.getByRole('button', { name: 'Close this explanation' }).click();
  await expect(explanation).toHaveCount(0);

  const footer = page.locator('footer[aria-label="Source"]');
  await expect(footer.getByText('IA', { exact: true })).toBeVisible();
  await expect(footer.getByText('Inside Adams', { exact: true })).toBeVisible();
  await expect(
    footer.getByText('Courtesy of the Library of Congress, Inside Adams blog. By Dana Whitfield.'),
  ).toBeVisible();
  const collected = formatFullDateTime(new Date(imported.collected), { timeZone: 'UTC' });
  await expect(footer.getByLabel(`Collected ${collected}`)).toHaveText(collected);
  await expect(footer.getByRole('link', { name: /Original/i })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Original/i })).toHaveCount(0);
});
