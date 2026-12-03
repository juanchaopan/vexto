import type { useClerk } from '@clerk/nextjs';
import { expect, type Page, type TestInfo } from '@playwright/test';

declare global {
  interface Window {
    Clerk?: ReturnType<typeof useClerk>;
  }
}

// Test accounts in the local Clerk stand-in (e2e/support/clerk-double.ts). Each account is created
// through the stand-in's Backend API and signed in with a one-time sign-in ticket.

/** How long a sign-in token made for a test stays valid. */
const SIGN_IN_TOKEN_SECONDS = 300;

function clerkApiBase(): string {
  const port = process.env.E2E_CLERK_PORT;
  if (!port) {
    throw new Error('E2E_CLERK_PORT is not set: run end-to-end tests with `task test-e2e`.');
  }
  return `http://127.0.0.1:${port}/v1`;
}

function secretKey(): string {
  const key = process.env.CLERK_SECRET_KEY;
  if (!key) {
    throw new Error('CLERK_SECRET_KEY is not set: run end-to-end tests with `task test-e2e`.');
  }
  return key;
}

async function clerkRequest(path: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(`${clerkApiBase()}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
  if (!response.ok) {
    throw new Error(`The Clerk stand-in answered ${path} with ${response.status}.`);
  }
  return response.json();
}

/** A Clerk test address of this run's browser project, so projects running side by side differ. */
export function testEmail(role: string, testInfo: TestInfo): string {
  const project = testInfo.project.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  return `vexto-e2e-${role}-${project}+clerk_test@example.com`;
}

/** The name on a Clerk account, which the avatar shows as initials. */
export type PersonName = { firstName: string; lastName: string };

type ClerkUser = { id: string; first_name: string | null; last_name: string | null };

async function findClerkUser(email: string): Promise<ClerkUser | undefined> {
  const [found] = (await clerkRequest(
    `/users?email_address=${encodeURIComponent(email)}`,
  )) as ClerkUser[];
  return found;
}

/**
 * Makes sure a Clerk user with this verified address exists, carrying `name` when one is given;
 * an existing user with another name is renamed.
 */
export async function ensureClerkUser(email: string, name?: PersonName): Promise<void> {
  const names = name ? { first_name: name.firstName, last_name: name.lastName } : {};
  const found = await findClerkUser(email);
  if (!found) {
    await clerkRequest('/users', {
      method: 'POST',
      body: JSON.stringify({ email_address: [email], skip_password_requirement: true, ...names }),
    });
    return;
  }
  if (name && (found.first_name !== name.firstName || found.last_name !== name.lastName)) {
    await clerkRequest(`/users/${found.id}`, { method: 'PATCH', body: JSON.stringify(names) });
  }
}

/** A one-time sign-in token for the Clerk user with this address. */
async function signInTicket(email: string): Promise<string> {
  const user = await findClerkUser(email);
  if (!user) {
    throw new Error(`There is no Clerk user with the address ${email}.`);
  }
  const { token } = (await clerkRequest('/sign_in_tokens', {
    method: 'POST',
    body: JSON.stringify({ user_id: user.id, expires_in_seconds: SIGN_IN_TOKEN_SECONDS }),
  })) as { token: string };
  return token;
}

/**
 * Signs the Clerk user with this address in from the sign-in page `page` shows, and returns a new
 * page of the same browser context, signed in, at `path`. Once signed in, the sign-in page may
 * navigate on its own, so the application opens in a page of its own; it opens only after Clerk
 * has written the session's cookies, which the server reads.
 */
export async function signInAndOpen(page: Page, email: string, path: string): Promise<Page> {
  const context = page.context();
  const ticket = await signInTicket(email);
  await page.waitForFunction(() => window.Clerk?.loaded === true);
  await page.evaluate(async (signInToken) => {
    const clerk = window.Clerk!;
    const attempt = await clerk.client!.signIn.create({ strategy: 'ticket', ticket: signInToken });
    if (attempt.status !== 'complete') {
      throw new Error(`Signing in with the sign-in token ended as ${attempt.status}.`);
    }
    await clerk.setActive({ session: attempt.createdSessionId });
  }, ticket);
  await expect
    .poll(async () => {
      const cookies = await context.cookies();
      return (
        cookies.some((cookie) => cookie.name === '__client_uat' && cookie.value !== '0') &&
        cookies.some((cookie) => cookie.name === '__session' && cookie.value.length > 0)
      );
    })
    .toBe(true);
  const signedIn = await context.newPage();
  await page.close();
  await signedIn.goto(path);
  return signedIn;
}
