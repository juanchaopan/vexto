import { expect, test } from '@playwright/test';

// What a visitor without a session gets: the sign-in page and refused interface requests. The
// smoke tests only read or receive 401 before touching data, so they also run against production:
// the page checks show that the deployed application reaches Clerk with its keys, and the
// interface checks show that its session guard rejects unauthenticated requests. Clerk's sign-in
// component is loaded from Clerk's servers when the page opens.

const CLERK_LOAD_TIMEOUT = 20_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICO_MAGIC = Buffer.from([0x00, 0x00, 0x01, 0x00]);

function readPngDimensions(buffer: Buffer): { width: number; height: number } {
  expect(buffer.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  expect(buffer.subarray(12, 16).toString('ascii')).toBe('IHDR');
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

test(
  'a visitor without a session is sent to the sign-in page',
  { tag: ['@smoke', '@production-safe'] },
  async ({ page }) => {
    await page.goto('/');

    await expect(page).toHaveURL(/\/sign-in/);
    await expect(page.getByRole('heading', { name: 'Sign in to vexto' })).toBeVisible({
      timeout: CLERK_LOAD_TIMEOUT,
    });
    await expect(page.getByText('Welcome! Please sign in to continue.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Continue with Google/ })).toBeVisible();
  },
);

test(
  'the interface refuses a request without a session',
  { tag: ['@smoke', '@production-safe'] },
  async ({ request }) => {
    const response = await request.get('/api/me');

    expect(response.status()).toBe(401);
    expect(response.headers()['cache-control']).toBe('no-store');
    expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  },
);

test(
  'a visitor without a session is sent to sign-in from Speak review',
  { tag: ['@smoke', '@production-safe'] },
  async ({ page }) => {
    await page.goto('/review/speak');

    await expect(page).toHaveURL(/\/sign-in/);
    await expect(page.getByRole('heading', { name: 'Sign in to vexto' })).toBeVisible({
      timeout: CLERK_LOAD_TIMEOUT,
    });
  },
);

test(
  'the Speak review endpoint refuses a request without a session',
  { tag: ['@smoke', '@production-safe'] },
  async ({ request }) => {
    const response = await request.post('/api/review/speak');

    expect(response.status()).toBe(401);
    expect(response.headers()['cache-control']).toBe('no-store');
    expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  },
);

test(
  'the sentence grammar endpoint refuses a request without a session',
  { tag: ['@smoke', '@production-safe'] },
  async ({ request }) => {
    const response = await request.post(
      '/api/articles/00000000-0000-4000-8000-000000000000/sentences/0/grammar',
    );

    expect(response.status()).toBe(401);
    expect(response.headers()['cache-control']).toBe('no-store');
    expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
  },
);

test(
  'app icons, brand logo and web app manifest are served and linked on sign-in',
  { tag: ['@smoke', '@production-safe'] },
  async ({ page, request }) => {
    const iconSvg = await request.get('/icon.svg');
    expect(iconSvg.status()).toBe(200);
    expect(iconSvg.headers()['content-type']).toContain('image/svg+xml');
    const iconSvgBody = await iconSvg.text();
    expect(iconSvgBody).toContain('<svg');
    expect(iconSvgBody).not.toContain('>v</text>');

    const logoSvg = await request.get('/vexto-logo.svg');
    expect(logoSvg.status()).toBe(200);
    expect(logoSvg.headers()['content-type']).toContain('image/svg+xml');
    const logoSvgBody = await logoSvg.text();
    expect(logoSvgBody).toContain('<svg');
    expect(logoSvgBody).toContain('vexto');
    expect(logoSvgBody).not.toContain('>v</text>');

    const favicon = await request.get('/favicon.ico');
    expect(favicon.status()).toBe(200);
    const faviconBody = await favicon.body();
    expect(faviconBody.length).toBeGreaterThan(ICO_MAGIC.length);
    expect(faviconBody.subarray(0, 4)).toEqual(ICO_MAGIC);

    const pngIcons = [
      { path: '/apple-icon.png', width: 180, height: 180 },
      { path: '/icons/icon-192.png', width: 192, height: 192 },
      { path: '/icons/icon-512.png', width: 512, height: 512 },
    ];
    for (const { path, width, height } of pngIcons) {
      const response = await request.get(path);
      expect(response.status(), path).toBe(200);
      expect(response.headers()['content-type'], path).toContain('image/png');
      expect(readPngDimensions(await response.body()), path).toEqual({ width, height });
    }

    const manifestResponse = await request.get('/manifest.webmanifest');
    expect(manifestResponse.status()).toBe(200);
    expect(manifestResponse.headers()['content-type']).toMatch(/manifest\+json|json/i);
    const manifest = (await manifestResponse.json()) as {
      name?: string;
      short_name?: string;
      display?: string;
      icons?: Array<{ src?: string; sizes?: string }>;
    };
    expect(manifest).toMatchObject({
      name: 'vexto',
      short_name: 'vexto',
      display: 'standalone',
    });
    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: '/icons/icon-192.png', sizes: '192x192' }),
        expect.objectContaining({ src: '/icons/icon-512.png', sizes: '512x512' }),
      ]),
    );

    await page.goto('/sign-in', { waitUntil: 'domcontentloaded' });
    const iconHrefs = await page
      .locator('head link[rel="icon"]')
      .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
    expect(
      iconHrefs.some((href) => href.includes('icon.svg') || href.includes('favicon.ico')),
    ).toBe(true);
    await expect(page.locator('head link[rel="apple-touch-icon"]')).toHaveAttribute(
      'href',
      /apple-icon\.png/,
    );
    await expect(page.locator('head link[rel="manifest"]')).toHaveAttribute(
      'href',
      /\/manifest\.webmanifest/,
    );
  },
);

test('the interface refuses a path with a dot in its last segment without a session', async ({
  request,
}) => {
  const response = await request.get('/api/vocabulary/not-a-card.json');

  expect(response.status()).toBe(401);
  expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
});
