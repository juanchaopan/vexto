import { defineConfig, devices } from '@playwright/test';

// Two ways to run:
//   - inside the pinned Playwright Linux container (`task test-e2e`), against a production build
//     started on a free port; screenshots are compared only here, so baselines match pixel for pixel;
//   - against a deployed application (`task test-smoke -- <url>`), with screenshots skipped.
const deployedUrl = process.env.E2E_BASE_URL;
const inContainer = process.env.E2E_CONTAINER === '1';
const port = process.env.E2E_PORT;
// Stand-ins for OpenAI and Clerk listen on their own free ports inside the container.
const openAiPort = process.env.E2E_OPENAI_PORT;
const clerkPort = process.env.E2E_CLERK_PORT;
// The name the container maps to its loopback address (scripts/test-e2e.ts).
const host = process.env.E2E_HOST;

if (!deployedUrl && !(inContainer && port && openAiPort && clerkPort && host)) {
  throw new Error(
    'Run end-to-end tests with `task test-e2e` and smoke tests with `task test-smoke -- <url>`.',
  );
}

const baseURL = deployedUrl ?? `http://${host}:${port}`;
const openAiURL = `http://127.0.0.1:${openAiPort}`;
const clerkURL = `http://127.0.0.1:${clerkPort}`;
const clerkHostURL = `http://${host}:${clerkPort}`;

export default defineConfig({
  testDir: 'e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: [['list'], ['html', { open: 'never' }]],
  ignoreSnapshots: !inContainer,
  // CI only compares; missing baselines are written on local runs in the container.
  updateSnapshots: process.env.CI ? 'none' : 'missing',
  expect: {
    toHaveScreenshot: { animations: 'disabled', caret: 'hide', scale: 'css' },
  },
  use: {
    baseURL,
    locale: 'en-US',
    timezoneId: 'UTC',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'iphone-webkit', use: { ...devices['iPhone 17'] } },
    { name: 'android-chromium', use: { ...devices['Pixel 10'] } },
  ],
  // The stand-ins for OpenAI and Clerk start first. The application listens on every loopback
  // address, IPv4 and IPv6, and calls both stand-ins with fake keys whatever .env.local holds.
  // Their output goes into the test output, so a failing page shows its error.
  webServer: deployedUrl
    ? undefined
    : [
        {
          command: `node e2e/support/openai-double.ts ${openAiPort}`,
          url: `${openAiURL}/health`,
          reuseExistingServer: false,
          timeout: 30_000,
          stdout: 'pipe',
          stderr: 'pipe',
        },
        {
          command: `node e2e/support/clerk-double.ts ${clerkPort} ${host} ${port}`,
          url: `${clerkURL}/health`,
          reuseExistingServer: false,
          timeout: 30_000,
          stdout: 'pipe',
          stderr: 'pipe',
        },
        {
          command: `pnpm exec next start --port ${port}`,
          url: `${baseURL}/api/health`,
          reuseExistingServer: false,
          timeout: 60_000,
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            OPENAI_BASE_URL: `${openAiURL}/v1`,
            OPENAI_API_KEY: 'sk-e2e-not-a-real-key',
            NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? '',
            CLERK_SECRET_KEY: process.env.CLERK_SECRET_KEY ?? '',
            CLERK_API_URL: clerkURL,
            NEXT_PUBLIC_CLERK_PROXY_URL: clerkHostURL,
            NEXT_PUBLIC_CLERK_JS_URL: `${clerkHostURL}/clerk.browser.js`,
            NEXT_PUBLIC_CLERK_UI_URL: `${clerkHostURL}/clerk.ui.js`,
            NEXT_PUBLIC_CLERK_TELEMETRY_DISABLED: '1',
          },
        },
      ],
});
