import { createVerify } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createClerkDouble } from '../e2e/support/clerk-double.ts';

let activeServer: Server | null = null;

async function startDouble() {
  const server = createClerkDouble({ host: 'vexto.localhost', appPort: 3000 });
  activeServer = server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

afterEach(async () => {
  if (activeServer) {
    const server = activeServer;
    activeServer = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('e2e/support/clerk-double', () => {
  it('serves health, JWKS, user lifecycle, sign-in tokens, RS256 session JWTs and browser scripts', async () => {
    const { baseUrl, port } = await startDouble();

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });

    const jwksRes = await fetch(`${baseUrl}/v1/jwks`);
    expect(jwksRes.status).toBe(200);
    const jwks = (await jwksRes.json()) as {
      keys: Array<{ kty: string; use: string; alg: string; kid: string; n: string; e: string }>;
    };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({ kty: 'RSA', use: 'sig', alg: 'RS256' });

    // Create, look up and rename a user.
    const createdRes = await fetch(`${baseUrl}/v1/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email_address: ['Alex.Test@example.com'],
        first_name: 'Alex',
        last_name: 'Chen',
      }),
    });
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as {
      object: string;
      id: string;
      first_name: string;
      last_name: string;
      primary_email_address_id: string;
      email_addresses: Array<{
        id: string;
        email_address: string;
        verification: { status: string };
        linked_to: unknown[];
      }>;
    };
    expect(created.object).toBe('user');
    expect(created.first_name).toBe('Alex');
    expect(created.email_addresses[0]).toMatchObject({
      email_address: 'Alex.Test@example.com',
      verification: { status: 'verified' },
      linked_to: [],
    });

    const listRes = await fetch(
      `${baseUrl}/v1/users?email_address=${encodeURIComponent('alex.test@example.com')}`,
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as Array<{ id: string }>;
    expect(listed.map((u) => u.id)).toEqual([created.id]);

    const patchRes = await fetch(`${baseUrl}/v1/users/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ first_name: 'Jordan', last_name: 'Lee' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { first_name: string; last_name: string };
    expect(patched).toMatchObject({ first_name: 'Jordan', last_name: 'Lee' });

    // Mint a one-time sign-in ticket and exchange it for a signed RS256 session JWT.
    const ticketRes = await fetch(`${baseUrl}/v1/sign_in_tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: created.id }),
    });
    expect(ticketRes.status).toBe(200);
    const { token: ticket } = (await ticketRes.json()) as { token: string };

    const signInRes = await fetch(`${baseUrl}/v1/e2e/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    expect(signInRes.status).toBe(200);
    const sessionData = (await signInRes.json()) as {
      sessionId: string;
      token: string;
      claims: { sub: string; sid: string; iss: string; azp: string };
      user: { fullName: string; primaryEmailAddress: { emailAddress: string } };
    };
    expect(sessionData.claims).toMatchObject({
      sub: created.id,
      sid: sessionData.sessionId,
      iss: 'https://vexto.localhost',
      azp: 'http://vexto.localhost:3000',
    });
    expect(sessionData.user.fullName).toBe('Jordan Lee');

    // Reusing the one-time ticket is rejected.
    const replayRes = await fetch(`${baseUrl}/v1/e2e/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    expect(replayRes.status).toBe(401);

    // Verify the JWT RS256 signature against the served JWK.
    const [rawHeader, rawPayload, rawSig] = sessionData.token.split('.');
    const header = JSON.parse(Buffer.from(rawHeader, 'base64url').toString('utf8')) as {
      alg: string;
      kid: string;
      cat: string;
    };
    expect(header).toMatchObject({
      alg: 'RS256',
      kid: jwks.keys[0].kid,
      cat: 'cl_B7d4PD111AAA',
    });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${rawHeader}.${rawPayload}`);
    expect(
      verifier.verify({ key: jwks.keys[0], format: 'jwk' }, Buffer.from(rawSig, 'base64url')),
    ).toBe(true);

    // Session lookup succeeds before sign-out and reports signedOut after sign-out.
    const activeRes = await fetch(`${baseUrl}/v1/e2e/session`, {
      headers: { Authorization: `Bearer ${sessionData.token}` },
    });
    expect(await activeRes.json()).toMatchObject({
      signedIn: true,
      sessionId: sessionData.sessionId,
    });

    await fetch(`${baseUrl}/v1/e2e/sign-out`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sessionData.sessionId }),
    });
    const signedOutRes = await fetch(`${baseUrl}/v1/e2e/session`, {
      headers: { Authorization: `Bearer ${sessionData.token}` },
    });
    expect(await signedOutRes.json()).toEqual({ signedIn: false });

    // Browser scripts and handshake flow work with CORS and nonce exchange.
    const browserJs = await fetch(`${baseUrl}/clerk.browser.js`, {
      headers: { Origin: 'http://vexto.localhost:3000' },
    });
    expect(browserJs.status).toBe(200);
    expect(browserJs.headers.get('content-type')).toContain('application/javascript');
    expect(browserJs.headers.get('access-control-allow-origin')).toBe(
      'http://vexto.localhost:3000',
    );
    expect(await browserJs.text()).toContain(`http://vexto.localhost:${port}`);

    const uiJs = await fetch(`${baseUrl}/clerk.ui.js`);
    expect(uiJs.status).toBe(200);
    expect(await uiJs.text()).toContain('__internal_ClerkUICtor');

    const handshakeRes = await fetch(
      `${baseUrl}/v1/client/handshake?redirect_url=${encodeURIComponent('http://vexto.localhost:3000/')}`,
      { redirect: 'manual' },
    );
    expect(handshakeRes.status).toBe(307);
    const redirectLocation = new URL(handshakeRes.headers.get('location') ?? '');
    const nonce = redirectLocation.searchParams.get('__clerk_handshake_nonce');
    expect(nonce).toBeTruthy();

    const payloadRes = await fetch(
      `${baseUrl}/v1/clients/handshake_payload?nonce=${encodeURIComponent(nonce!)}`,
    );
    expect(payloadRes.status).toBe(200);
    expect(await payloadRes.json()).toEqual({
      directives: ['__clerk_db_jwt=e2e-dev-browser; Path=/; SameSite=Lax'],
    });
  });

  it('clears stale session cookies for matching handshake reasons and rejects invalid redirect_url', async () => {
    const { baseUrl } = await startDouble();
    const expectedClearDirectives = [
      '__clerk_db_jwt=e2e-dev-browser; Path=/; SameSite=Lax',
      '__session=; Path=/; Max-Age=0; SameSite=Lax',
      '__client_uat=0; Path=/; SameSite=Lax',
    ];

    for (const reason of [
      'client-uat-but-no-session-token',
      'session-token-but-no-client-uat',
      'session-token-nbf',
      'session-token-iat-in-the-future',
      'session-token-expired-refresh-non-eligible-no-refresh-cookie',
    ]) {
      const handshakeRes = await fetch(
        `${baseUrl}/v1/client/handshake?redirect_url=${encodeURIComponent('http://vexto.localhost:3000/')}&__clerk_handshake_reason=${encodeURIComponent(reason)}`,
        { redirect: 'manual' },
      );
      expect(handshakeRes.status).toBe(307);
      const nonce = new URL(handshakeRes.headers.get('location') ?? '').searchParams.get(
        '__clerk_handshake_nonce',
      );
      expect(nonce).toBeTruthy();

      const payloadRes = await fetch(
        `${baseUrl}/v1/clients/handshake_payload?nonce=${encodeURIComponent(nonce!)}`,
      );
      expect(payloadRes.status).toBe(200);
      expect(await payloadRes.json()).toEqual({ directives: expectedClearDirectives });
    }

    const invalidRedirectRes = await fetch(
      `${baseUrl}/v1/client/handshake?redirect_url=${encodeURIComponent('not-a-valid-url')}`,
      { redirect: 'manual' },
    );
    expect(invalidRedirectRes.status).toBe(400);
    expect(await invalidRedirectRes.json()).toEqual({
      errors: [{ message: 'Invalid redirect_url.' }],
    });
  });

  it('returns 400 for non-object JSON bodies and malformed path parameters', async () => {
    const { baseUrl } = await startDouble();

    for (const rawBody of ['null', 'false', '0', '""', '[]']) {
      const res = await fetch(`${baseUrl}/v1/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        errors: [{ message: 'Expected a JSON object.' }],
      });
    }

    const badUserIdRes = await fetch(`${baseUrl}/v1/users/%ZZ`);
    expect(badUserIdRes.status).toBe(400);
    expect(await badUserIdRes.json()).toEqual({
      errors: [{ message: 'Invalid path parameter.' }],
    });

    const badSessionIdRes = await fetch(`${baseUrl}/v1/e2e/sessions/%ZZ/token`, {
      method: 'POST',
    });
    expect(badSessionIdRes.status).toBe(400);
    expect(await badSessionIdRes.json()).toEqual({
      errors: [{ message: 'Invalid path parameter.' }],
    });
  });
});
