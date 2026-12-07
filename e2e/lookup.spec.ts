import {
  expect as baseExpect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { DEMO_ARTICLES, seedDemoArticles } from './support/articles.ts';
import { ensureClerkUser, signInAndOpen, testEmail } from './support/clerk.ts';
import { inviteMember } from './support/members.ts';

// Looking words up in the reader (.docs/design/screens.md, 查词) against the demo article of the
// confirmed prototype. The application calls the stand-in for OpenAI of
// e2e/support/openai-double.ts, which gives the prototype's explanations; there is no speech
// service in this run, so word audio shows as not available.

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

const explanation = (page: Page, name: string) =>
  page.getByRole('region', { name: `Explanation of ${name}` });

/** Drags across two adjacent words with the mouse so the browser keeps a real text selection. */
async function dragSelectPhrase(page: Page, first: Locator, last: Locator) {
  // Center the word so the phrase is never obscured by the sticky top bar or fixed bottom player.
  await first.evaluate((element) =>
    element.scrollIntoView({ block: 'center', behavior: 'instant' }),
  );
  const startBox = await first.boundingBox();
  const endBox = await last.boundingBox();
  if (!startBox || !endBox) {
    throw new Error('Selected words are not visible on the page.');
  }
  await page.mouse.move(startBox.x + 2, startBox.y + startBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(endBox.x + endBox.width - 2, endBox.y + endBox.height / 2, { steps: 8 });
  await page.mouse.up();
}

test('a member looks up a word, goes through its examples and looks up a word of one', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberReading(signInPage, 'lookup', testInfo);

  await page.locator('[data-sentence] span', { hasText: /^resilient$/ }).click();

  const resilient = explanation(page, 'resilient');
  await expect(resilient.getByRole('heading', { name: 'resilient', level: 2 })).toBeVisible();
  await expect(resilient.getByText('adjective')).toBeVisible();
  await expect(resilient.getByText('有韧性的；经得起损耗的')).toBeVisible();
  await expect(resilient.getByText('1 / 2')).toBeVisible();
  await expect(resilient.getByRole('button', { name: 'Previous example' })).toBeDisabled();

  await resilient.getByRole('button', { name: 'Next example' }).click();
  await expect(resilient.getByText('2 / 2')).toBeVisible();
  await expect(page.getByText('Example 2 of 2')).toBeVisible();
  await resilient.getByRole('button', { name: 'Previous example' }).click();

  await resilient.getByText('coating', { exact: true }).click();
  const coating = explanation(page, 'coating');
  await expect(coating.getByText('涂层；覆盖层')).toBeVisible();
  await expect(resilient).toHaveAttribute('inert', '');

  await coating.getByRole('button', { name: 'Close this explanation' }).click();
  await expect(coating).toHaveCount(0);
  await expect(resilient).not.toHaveAttribute('inert');

  await resilient.getByRole('button', { name: 'Play word' }).click();
  await expect(resilient.getByRole('alert')).toContainText("Audio isn't available right now.");

  await resilient.getByRole('button', { name: 'Close this explanation' }).click();
  await expect(resilient).toHaveCount(0);
});

test('the Select words helper looks up the chosen words and refuses more than eight', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberReading(signInPage, 'select-words', testInfo);

  const selectWords = page.getByRole('button', { name: 'Select words for lookup' }).first();
  await selectWords.click();
  const tool = page.getByRole('dialog', { name: 'Select words' });
  await tool.getByRole('combobox', { name: 'Sentence' }).selectOption('2');
  await tool.getByRole('combobox', { name: 'From' }).selectOption('5');
  await tool.getByRole('combobox', { name: 'To' }).selectOption('6');
  await tool.getByRole('button', { name: 'Look up' }).click();

  const chosen = explanation(page, 'resilient enough');
  await expect(chosen.getByText('所选词语在当前句子中的含义')).toBeVisible();
  await expect(chosen.getByText('1 / 2')).toBeVisible();

  await page.keyboard.press('ArrowRight');
  await expect(chosen.getByText('2 / 2')).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await expect(chosen.getByText('1 / 2')).toBeVisible();

  await selectWords.click();
  await tool.getByRole('combobox', { name: 'Sentence' }).selectOption('1');
  await tool.getByRole('combobox', { name: 'To' }).selectOption('8');
  await tool.getByRole('button', { name: 'Look up' }).click();

  await expect(page.getByText('Select up to 8 words.')).toBeVisible();
  await expect(chosen).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(chosen).toHaveCount(0);
  await expect(selectWords).toBeFocused();
});

test('drag-selecting multiple words keeps example navigation and Close working on parent and nested explanations', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberReading(signInPage, 'drag-lookup', testInfo);

  const sentence = page.locator('[data-sentence="2"]');
  await dragSelectPhrase(
    page,
    sentence.locator('span', { hasText: /^resilient$/ }),
    sentence.locator('span', { hasText: /^enough$/ }),
  );

  const parent = explanation(page, 'resilient enough');
  await expect(parent.getByText('所选词语在当前句子中的含义')).toBeVisible();
  await expect(parent.getByText('1 / 2')).toBeVisible();

  await parent.getByRole('button', { name: 'Next example' }).click();
  await expect(parent.getByText('2 / 2')).toBeVisible();
  await parent.getByRole('button', { name: 'Previous example' }).click();
  await expect(parent.getByText('1 / 2')).toBeVisible();

  await parent.getByRole('button', { name: 'Close this explanation' }).click();
  await expect(parent).toHaveCount(0);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  await expect(page.getByRole('region', { name: /^Explanation/ })).toHaveCount(0);

  await dragSelectPhrase(
    page,
    sentence.locator('span', { hasText: /^keep$/ }),
    sentence.locator('span', { hasText: /^working$/ }),
  );

  const secondParent = explanation(page, 'keep working');
  await expect(secondParent.getByText('所选词语在当前句子中的含义')).toBeVisible();
  await expect(secondParent.getByText('1 / 2')).toBeVisible();

  await dragSelectPhrase(
    page,
    secondParent.locator('[data-lookup-text] span', { hasText: /^useful$/ }),
    secondParent.locator('[data-lookup-text] span', { hasText: /^word$/ }),
  );

  const nested = explanation(page, 'useful word');
  await expect(nested.getByText('所选词语在当前句子中的含义')).toBeVisible();
  await expect(secondParent).toHaveAttribute('inert', '');
  await expect(nested.getByText('1 / 2')).toBeVisible();

  await nested.getByRole('button', { name: 'Next example' }).click();
  await expect(nested.getByText('2 / 2')).toBeVisible();

  await nested.getByRole('button', { name: 'Close this explanation' }).click();
  await expect(nested).toHaveCount(0);
  await expect(secondParent).not.toHaveAttribute('inert');
  await expect(secondParent).toBeVisible();

  await secondParent.getByRole('button', { name: 'Close this explanation' }).click();
  await expect(secondParent).toHaveCount(0);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  await expect(page.getByRole('region', { name: /^Explanation/ })).toHaveCount(0);
});

test('keyboard shortcuts drive Select words, lookup actions, nested lookup and focus restore', async ({
  page: signInPage,
}, testInfo) => {
  const page = await memberReading(signInPage, 'keyboard-lookup', testInfo);
  const selectWords = page.getByRole('button', { name: 'Select words for lookup' }).first();

  // Move to sentence 3, then press w so Select words pre-selects sentence 3.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('[data-sentence-row="2"][data-active]')).toBeVisible();

  await page.keyboard.press('w');
  const tool = page.getByRole('dialog', { name: 'Select words' });
  await expect(tool).toBeVisible();
  await expect(tool.getByRole('combobox', { name: 'Sentence' })).toHaveValue('2');
  await tool.getByRole('combobox', { name: 'From' }).selectOption('5');
  const toSelect = tool.getByRole('combobox', { name: 'To' });
  await toSelect.selectOption('5');
  await toSelect.press('Enter');

  const resilient = explanation(page, 'resilient');
  await expect(resilient.getByRole('heading', { name: 'resilient', level: 2 })).toBeVisible();
  await expect(resilient.getByText('有韧性的；经得起损耗的')).toBeVisible();
  await expect(resilient.getByText('1 / 2')).toBeVisible();

  // p plays word audio, e plays example audio, ArrowRight steps examples, r refreshes the example,
  // and s saves the word to Vocabulary.
  const wordAudioRequest = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/media/playback') &&
      request.method() === 'POST' &&
      (request.postDataJSON() as { kind?: string } | null)?.kind === 'lookup-word',
  );
  await page.keyboard.press('p');
  await wordAudioRequest;
  await expect(resilient.getByRole('alert')).toContainText("Audio isn't available right now.");

  const exampleAudioRequest = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/media/playback') &&
      request.method() === 'POST' &&
      (request.postDataJSON() as { kind?: string } | null)?.kind === 'lookup-example',
  );
  await page.keyboard.press('e');
  await exampleAudioRequest;

  await page.keyboard.press('ArrowRight');
  await expect(resilient.getByText('2 / 2')).toBeVisible();
  await expect(page.getByText('Example 2 of 2')).toBeVisible();

  await page.keyboard.press('r');
  await expect(resilient.getByText(/shows how a resilient idea can help people/)).toBeVisible();

  await page.keyboard.press('s');
  await expect(page.getByText('Saved to Vocabulary.')).toBeVisible();
  await expect(resilient.getByRole('button', { name: 'Saved to Vocabulary' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  // w opens Select words for the current example to push a nested lookup layer, and Escape unwinds
  // each layer cleanly before restoring focus to Select words in the reader.
  await page.keyboard.press('w');
  await expect(tool).toBeVisible();
  await tool.getByRole('combobox', { name: 'From' }).press('Enter');
  await expect(page.locator('[data-lookup-layer]')).toHaveCount(2);
  await expect(resilient).toHaveAttribute('inert', '');

  await page.keyboard.press('Escape');
  await expect(page.locator('[data-lookup-layer]')).toHaveCount(1);
  await expect(resilient).not.toHaveAttribute('inert');
  await expect(resilient).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(page.locator('[data-lookup-layer]')).toHaveCount(0);
  await expect(selectWords).toBeFocused();
});
