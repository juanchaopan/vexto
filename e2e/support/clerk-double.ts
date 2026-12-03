// Local Clerk stand-in for container end-to-end tests. It serves:
//   - Backend API endpoints that @clerk/backend and e2e/support/clerk.ts call:
//     GET /health, GET /v1/jwks, GET/POST /v1/users, GET/PATCH /v1/users/:id,
//     POST /v1/sign_in_tokens, and GET /v1/clients/handshake_payload;
//   - Development handshake redirect endpoint (GET /v1/client/handshake);
//   - Browser scripts (GET /clerk.browser.js and GET /clerk.ui.js) and session endpoints
//     (/v1/e2e/sign-in, /v1/e2e/session, /v1/e2e/sessions/:id/token, /v1/e2e/sign-out).
//
// Each startup generates an ephemeral 2048-bit RSA keypair and signs real RS256 session JWTs, so
// @clerk/nextjs clerkMiddleware() and auth() verify tokens against /v1/jwks without contacting
// Clerk's hosted services.
// Usage: node e2e/support/clerk-double.ts <clerkPort> <host> <appPort>
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';

type StoredUser = {
  id: string;
  emailId: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  createdAt: number;
  updatedAt: number;
};

type StoredTicket = {
  userId: string;
  expiresAt: number;
};

type StoredSession = {
  id: string;
  userId: string;
};

type SessionClaims = {
  azp: string;
  exp: number;
  iat: number;
  iss: string;
  jti: string;
  nbf: number;
  sid: string;
  sts: 'active';
  sub: string;
  v: 2;
};

export type ClerkDoubleOptions = {
  host: string;
  appPort: number;
};

const SESSION_LIFETIME_SECONDS = 3600;
// Session JWT category header expected by @clerk/backend's jwtCategories check.
const JWT_CATEGORY_SESSION_TOKEN = 'cl_B7d4PD111AAA';
const DEV_BROWSER_COOKIE = '__clerk_db_jwt=e2e-dev-browser; Path=/; SameSite=Lax';
const CLEAR_SESSION_COOKIES = [
  '__session=; Path=/; Max-Age=0; SameSite=Lax',
  '__client_uat=0; Path=/; SameSite=Lax',
] as const;
const STALE_COOKIE_REASONS = new Set([
  'session-token-but-no-client-uat',
  'client-uat-but-no-session-token',
  'session-token-nbf',
  'session-token-iat-in-the-future',
]);
const EXPIRED_REFRESH_REASON_PREFIX = 'session-token-expired-refresh-';

function shouldClearStaleCookies(reason: string | null): boolean {
  return Boolean(
    reason &&
    (STALE_COOKIE_REASONS.has(reason) || reason.startsWith(EXPIRED_REFRESH_REASON_PREFIX)),
  );
}

function prefixedId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '')}`;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function backendUserJson(user: StoredUser) {
  return {
    object: 'user',
    id: user.id,
    first_name: user.firstName,
    last_name: user.lastName,
    primary_email_address_id: user.emailId,
    email_addresses: [
      {
        object: 'email_address',
        id: user.emailId,
        email_address: user.email,
        verification: {
          status: 'verified',
          strategy: 'admin',
          external_verification_redirect_url: null,
          attempts: null,
          expire_at: null,
          nonce: null,
        },
        linked_to: [],
      },
    ],
    phone_numbers: [],
    web3_wallets: [],
    external_accounts: [],
    enterprise_accounts: [],
    password_enabled: false,
    totp_enabled: false,
    backup_code_enabled: false,
    two_factor_enabled: false,
    banned: false,
    locked: false,
    created_at: user.createdAt,
    updated_at: user.updatedAt,
    image_url: '',
    has_image: false,
    primary_phone_number_id: null,
    primary_web3_wallet_id: null,
    last_sign_in_at: null,
    external_id: null,
    username: null,
    public_metadata: {},
    private_metadata: {},
    unsafe_metadata: {},
    last_active_at: null,
    create_organization_enabled: false,
    create_organizations_limit: null,
    delete_self_enabled: true,
    legal_accepted_at: null,
    locale: null,
    timezone: null,
    deprovisioned: false,
  };
}

function clientUserJson(user: StoredUser) {
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || null;
  const primaryEmail = {
    id: user.emailId,
    emailAddress: user.email,
    verification: { status: 'verified' },
  };
  return {
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    fullName,
    primaryEmailAddressId: user.emailId,
    primaryEmailAddress: primaryEmail,
    emailAddresses: [primaryEmail],
    organizationMemberships: [],
  };
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) {
    return {};
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

function corsHeaders(request: IncomingMessage, allowedOrigin: string): Record<string, string> {
  const origin = request.headers.origin;
  return {
    'Access-Control-Allow-Origin': origin === allowedOrigin ? allowedOrigin : '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    Vary: 'Origin',
  };
}

function browserScriptSource(clerkBaseUrl: string): string {
  const baseUrlLiteral = JSON.stringify(clerkBaseUrl);
  const devBrowserCookieLiteral = JSON.stringify(DEV_BROWSER_COOKIE);
  const clearSessionCookiesLiteral = JSON.stringify(CLEAR_SESSION_COOKIES);
  return `(() => {
  const BASE_URL = ${baseUrlLiteral};
  const DEV_BROWSER_COOKIE = ${devBrowserCookieLiteral};
  const CLEAR_SESSION_COOKIES = ${clearSessionCookiesLiteral};
  let loaded = false;
  let status = 'loading';
  let loadOptions = {};
  let activeUser = null;
  let activeSession = null;
  let sessionEpoch = 0;
  const listeners = new Set();
  const statusListeners = new Set();
  const pendingSessions = new Map();

  function readCookie(name) {
    const prefix = name + '=';
    for (const part of document.cookie.split(';')) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        return trimmed.slice(prefix.length);
      }
    }
    return '';
  }

  function writeSessionCookies(token, iat) {
    document.cookie = DEV_BROWSER_COOKIE;
    document.cookie = '__session=' + token + '; Path=/; SameSite=Lax';
    document.cookie = '__client_uat=' + String(iat) + '; Path=/; SameSite=Lax';
  }

  function clearSessionCookies() {
    for (const cookie of CLEAR_SESSION_COOKIES) {
      document.cookie = cookie;
    }
  }

  const client = {
    get sessions() {
      return activeSession ? [activeSession] : [];
    },
    get signedInSessions() {
      return activeSession ? [activeSession] : [];
    },
    signIn: {
      async create(params) {
        if (!params || params.strategy !== 'ticket' || !params.ticket) {
          throw new Error('Only ticket sign-in is supported by the E2E Clerk stand-in.');
        }
        const response = await fetch(BASE_URL + '/v1/e2e/sign-in', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: params.ticket }),
        });
        if (!response.ok) {
          throw new Error('Ticket sign-in failed with ' + response.status + '.');
        }
        const data = await response.json();
        pendingSessions.set(data.sessionId, data);
        return { status: 'complete', createdSessionId: data.sessionId };
      },
    },
  };

  let lastEmitted = { client, session: null, user: null, organization: null };

  function emitResources() {
    lastEmitted = {
      client,
      session: activeSession,
      user: activeUser,
      organization: null,
    };
    for (const listener of listeners) {
      listener(lastEmitted);
    }
  }

  function emitStatus(next) {
    status = next;
    for (const listener of statusListeners) {
      listener(status);
    }
  }

  function activateSession(data) {
    sessionEpoch += 1;
    writeSessionCookies(data.token, data.iat);
    applySessionData(data);
    emitResources();
  }

  function clearSession() {
    sessionEpoch += 1;
    activeUser = null;
    activeSession = null;
    clearSessionCookies();
    emitResources();
  }

  async function refreshSessionToken(sessionId) {
    const epoch = sessionEpoch;
    const response = await fetch(BASE_URL + '/v1/e2e/sessions/' + encodeURIComponent(sessionId) + '/token', {
      method: 'POST',
    });
    if (!response.ok || epoch !== sessionEpoch) {
      return null;
    }
    const data = await response.json();
    if (epoch !== sessionEpoch) {
      return null;
    }
    activateSession(data);
    return data.token;
  }

  function applySessionData(data) {
    activeUser = data.user;
    activeSession = {
      id: data.sessionId,
      status: 'active',
      actor: null,
      factorVerificationAge: null,
      lastActiveToken: { jwt: { claims: data.claims } },
      async getToken() {
        return refreshSessionToken(data.sessionId);
      },
    };
  }

  function renderSignInCard(node) {
    node.textContent = '';
    const root = document.createElement('div');
    root.className = 'cl-rootBox';
    root.style.width = '350px';
    root.style.minHeight = '296px';
    root.style.boxSizing = 'border-box';
    root.style.display = 'flex';
    root.style.flexDirection = 'column';
    root.style.justifyContent = 'center';
    root.style.alignItems = 'center';
    root.style.gap = '12px';
    root.style.padding = '32px';
    root.style.background = 'var(--color-surface, #ffffff)';
    root.style.border = '1px solid var(--color-line, #e5e7eb)';
    root.style.borderRadius = '8px';

    const heading = document.createElement('h1');
    heading.textContent = 'Sign in to vexto';
    heading.style.margin = '0';
    heading.style.fontSize = '17px';
    heading.style.fontWeight = '700';

    const subtitle = document.createElement('p');
    subtitle.textContent = 'Welcome! Please sign in to continue.';
    subtitle.style.margin = '0';
    subtitle.style.fontSize = '13px';
    subtitle.style.color = 'var(--color-muted, #6b7280)';

    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Continue with Google';
    button.style.width = '100%';
    button.style.padding = '10px 16px';
    button.style.border = '1px solid var(--color-line, #d1d5db)';
    button.style.borderRadius = '4px';
    button.style.background = 'var(--color-surface, #ffffff)';
    button.style.fontSize = '14px';
    button.style.cursor = 'pointer';

    root.append(heading, subtitle, button);
    node.append(root);
  }

  const clerk = {
    version: 'e2e-double',
    uiVersion: 'e2e-double',
    instanceType: 'development',
    isStandardBrowser: true,
    client,
    telemetry: { record() {} },
    get loaded() {
      return loaded;
    },
    get status() {
      return status;
    },
    isReady() {
      return loaded;
    },
    get user() {
      return activeUser;
    },
    get session() {
      return activeSession;
    },
    get organization() {
      return null;
    },
    get isSignedIn() {
      return Boolean(activeSession && activeUser);
    },
    get __internal_lastEmittedResources() {
      return lastEmitted;
    },
    on(event, listener, options) {
      if (event === 'status') {
        statusListeners.add(listener);
        if (options && options.notify) {
          listener(status);
        }
      }
    },
    off(event, listener) {
      if (event === 'status') {
        statusListeners.delete(listener);
      }
    },
    addListener(listener, options) {
      listeners.add(listener);
      if (!options || !options.skipInitialEmit) {
        listener(lastEmitted);
      }
      return () => {
        listeners.delete(listener);
      };
    },
    async load(options) {
      loadOptions = options || {};
      const token = readCookie('__session');
      const clientUat = readCookie('__client_uat');
      if (token && clientUat && clientUat !== '0') {
        const epoch = sessionEpoch;
        try {
          const response = await fetch(BASE_URL + '/v1/e2e/session', {
            headers: { Authorization: 'Bearer ' + token },
          });
          if (response.ok && epoch === sessionEpoch) {
            const data = await response.json();
            if (epoch === sessionEpoch && data.signedIn) {
              applySessionData(data);
            }
          }
        } catch {
          if (epoch === sessionEpoch) {
            activeUser = null;
            activeSession = null;
          }
        }
      }
      loaded = true;
      emitResources();
      emitStatus('ready');
    },
    async setActive(params) {
      const sessionId = params && params.session;
      if (!sessionId) {
        clearSession();
        return;
      }
      const data = pendingSessions.get(sessionId);
      pendingSessions.delete(sessionId);
      if (data) {
        activateSession(data);
        return;
      }
      const token = await refreshSessionToken(sessionId);
      if (!token) {
        throw new Error('Could not activate session ' + sessionId + '.');
      }
    },
    async signOut(options) {
      sessionEpoch += 1;
      const sessionId = activeSession ? activeSession.id : null;
      if (sessionId) {
        await fetch(BASE_URL + '/v1/e2e/sign-out', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        }).catch(() => undefined);
      }
      clearSession();
      const target = (options && options.redirectUrl) || loadOptions.afterSignOutUrl;
      if (target) {
        window.location.assign(target);
      }
    },
    mountSignIn(node) {
      if (node) {
        renderSignInCard(node);
      }
    },
    unmountSignIn(node) {
      if (node) {
        node.textContent = '';
      }
    },
    async __internal_updateProps() {},
    buildSignInUrl() {
      return loadOptions.signInUrl || '/sign-in';
    },
    buildSignUpUrl() {
      return loadOptions.signUpUrl || '/sign-in';
    },
    buildAfterSignInUrl() {
      return loadOptions.signInFallbackRedirectUrl || '/';
    },
    buildAfterSignUpUrl() {
      return loadOptions.signUpFallbackRedirectUrl || '/';
    },
    buildAfterSignOutUrl() {
      return loadOptions.afterSignOutUrl || '/sign-in';
    },
    navigate(to) {
      if (to) {
        window.location.assign(to);
      }
    },
  };

  window.Clerk = clerk;
})();
`;
}

const UI_SCRIPT_SOURCE = 'window.__internal_ClerkUICtor = class ClerkUI {};\n';

/** Creates an in-memory Clerk stand-in HTTP server with an ephemeral RS256 signing key. */
export function createClerkDouble(options: ClerkDoubleOptions): Server {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = `e2e-${randomUUID().slice(0, 8)}`;
  const publicJwk = {
    ...publicKey.export({ format: 'jwk' }),
    use: 'sig',
    alg: 'RS256',
    kid,
  };

  const usersById = new Map<string, StoredUser>();
  const tickets = new Map<string, StoredTicket>();
  const sessions = new Map<string, StoredSession>();
  const handshakeNonces = new Map<string, string[]>();

  const allowedOrigin = `http://${options.host}:${options.appPort}`;
  const issuer = `https://${options.host}`;

  function signJwt(payload: SessionClaims): string {
    const header = base64Url(
      JSON.stringify({ alg: 'RS256', typ: 'JWT', kid, cat: JWT_CATEGORY_SESSION_TOKEN }),
    );
    const body = base64Url(JSON.stringify(payload));
    const signingInput = `${header}.${body}`;
    const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKey);
    return `${signingInput}.${base64Url(signature)}`;
  }

  function mintSessionToken(session: StoredSession, user: StoredUser) {
    const iat = Math.floor(Date.now() / 1000);
    const claims: SessionClaims = {
      azp: allowedOrigin,
      exp: iat + SESSION_LIFETIME_SECONDS,
      iat,
      iss: issuer,
      jti: prefixedId('tok'),
      nbf: iat - 5,
      sid: session.id,
      sts: 'active',
      sub: user.id,
      v: 2,
    };
    return {
      sessionId: session.id,
      token: signJwt(claims),
      iat,
      claims,
      user: clientUserJson(user),
    };
  }

  function decodeBearerSession(request: IncomingMessage): {
    session: StoredSession;
    user: StoredUser;
    token: string;
    claims: SessionClaims;
  } | null {
    const authHeader = request.headers.authorization ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const parts = token.split('.');
    if (parts.length !== 3) {
      return null;
    }
    try {
      const claims = JSON.parse(
        Buffer.from(parts[1], 'base64url').toString('utf8'),
      ) as SessionClaims;
      if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000)) {
        return null;
      }
      const session = sessions.get(claims.sid);
      const user = session ? usersById.get(session.userId) : undefined;
      if (!session || !user || user.id !== claims.sub) {
        return null;
      }
      return { session, user, token, claims };
    } catch {
      return null;
    }
  }

  function sendJson(
    request: IncomingMessage,
    response: ServerResponse,
    status: number,
    body: unknown,
  ) {
    response.writeHead(status, {
      ...corsHeaders(request, allowedOrigin),
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    response.end(JSON.stringify(body));
  }

  function sendError(
    request: IncomingMessage,
    response: ServerResponse,
    status: number,
    message: string,
  ) {
    sendJson(request, response, status, { errors: [{ message }] });
  }

  async function readJsonOr400(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<Record<string, unknown> | null> {
    let parsed: unknown;
    try {
      parsed = await readJsonBody(request);
    } catch (error) {
      if (error instanceof SyntaxError) {
        sendError(request, response, 400, 'Invalid JSON.');
        return null;
      }
      throw error;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      sendError(request, response, 400, 'Expected a JSON object.');
      return null;
    }
    return parsed as Record<string, unknown>;
  }

  function decodePathParamOr400(
    raw: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): string | null {
    try {
      return decodeURIComponent(raw);
    } catch (error) {
      if (error instanceof URIError) {
        sendError(request, response, 400, 'Invalid path parameter.');
        return null;
      }
      throw error;
    }
  }

  function sendJs(request: IncomingMessage, response: ServerResponse, source: string) {
    response.writeHead(200, {
      ...corsHeaders(request, allowedOrigin),
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(source);
  }

  let clerkBaseUrl = '';
  let cachedBrowserScript = '';

  function resolveListeningState() {
    const address = server.address();
    if (!address || typeof address !== 'object') {
      throw new Error('Clerk double server is not listening on a TCP port.');
    }
    clerkBaseUrl = `http://${options.host}:${address.port}`;
    cachedBrowserScript = browserScriptSource(clerkBaseUrl);
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    if (!clerkBaseUrl) {
      resolveListeningState();
    }
    const method = request.method ?? 'GET';
    const url = new URL(request.url ?? '/', clerkBaseUrl);

    if (method === 'OPTIONS') {
      response.writeHead(204, corsHeaders(request, allowedOrigin));
      response.end();
      return;
    }

    if (method === 'GET' && url.pathname === '/health') {
      sendJson(request, response, 200, { status: 'ok' });
      return;
    }

    if (method === 'GET' && url.pathname === '/clerk.browser.js') {
      sendJs(request, response, cachedBrowserScript);
      return;
    }

    if (method === 'GET' && url.pathname === '/clerk.ui.js') {
      sendJs(request, response, UI_SCRIPT_SOURCE);
      return;
    }

    if (method === 'GET' && url.pathname === '/v1/jwks') {
      sendJson(request, response, 200, { keys: [publicJwk] });
      return;
    }

    if (method === 'GET' && url.pathname === '/v1/client/handshake') {
      const redirectParam = url.searchParams.get('redirect_url');
      if (!redirectParam) {
        sendError(request, response, 400, 'Missing redirect_url.');
        return;
      }
      let target: URL;
      try {
        target = new URL(redirectParam);
      } catch {
        sendError(request, response, 400, 'Invalid redirect_url.');
        return;
      }
      const reason = url.searchParams.get('__clerk_handshake_reason');
      const directives: string[] = [DEV_BROWSER_COOKIE];
      if (shouldClearStaleCookies(reason)) {
        directives.push(...CLEAR_SESSION_COOKIES);
      }
      const nonce = randomUUID();
      handshakeNonces.set(nonce, directives);
      target.searchParams.set('__clerk_handshake_nonce', nonce);
      response.writeHead(307, {
        Location: target.toString(),
        'Cache-Control': 'no-store',
      });
      response.end();
      return;
    }

    if (method === 'GET' && url.pathname === '/v1/clients/handshake_payload') {
      const nonce = url.searchParams.get('nonce') ?? '';
      const directives = handshakeNonces.get(nonce) ?? [DEV_BROWSER_COOKIE];
      handshakeNonces.delete(nonce);
      sendJson(request, response, 200, { directives });
      return;
    }

    if (method === 'GET' && url.pathname === '/v1/users') {
      const wanted = url.searchParams
        .getAll('email_address')
        .map((email) => email.trim().toLowerCase());
      const matches = [...usersById.values()].filter(
        (user) => wanted.length === 0 || wanted.includes(user.email.toLowerCase()),
      );
      sendJson(request, response, 200, matches.map(backendUserJson));
      return;
    }

    if (method === 'POST' && url.pathname === '/v1/users') {
      const body = await readJsonOr400(request, response);
      if (!body) {
        return;
      }
      const emails = Array.isArray(body.email_address)
        ? body.email_address.filter((item): item is string => typeof item === 'string')
        : [];
      const email = emails[0]?.trim();
      if (!email) {
        sendError(request, response, 422, 'email_address is required.');
        return;
      }
      const existing = [...usersById.values()].find(
        (candidate) => candidate.email.toLowerCase() === email.toLowerCase(),
      );
      if (existing) {
        sendError(request, response, 422, 'Email address already exists.');
        return;
      }
      const now = Date.now();
      const user: StoredUser = {
        id: prefixedId('user'),
        emailId: prefixedId('idn'),
        email,
        firstName: typeof body.first_name === 'string' ? body.first_name : null,
        lastName: typeof body.last_name === 'string' ? body.last_name : null,
        createdAt: now,
        updatedAt: now,
      };
      usersById.set(user.id, user);
      sendJson(request, response, 200, backendUserJson(user));
      return;
    }

    const userMatch = /^\/v1\/users\/([^/]+)$/.exec(url.pathname);
    if (userMatch && (method === 'GET' || method === 'PATCH')) {
      const userId = decodePathParamOr400(userMatch[1], request, response);
      if (userId === null) {
        return;
      }
      const user = usersById.get(userId);
      if (!user) {
        sendError(request, response, 404, 'User not found.');
        return;
      }
      if (method === 'PATCH') {
        const body = await readJsonOr400(request, response);
        if (!body) {
          return;
        }
        if (typeof body.first_name === 'string' || body.first_name === null) {
          user.firstName = body.first_name;
        }
        if (typeof body.last_name === 'string' || body.last_name === null) {
          user.lastName = body.last_name;
        }
        user.updatedAt = Date.now();
      }
      sendJson(request, response, 200, backendUserJson(user));
      return;
    }

    if (method === 'POST' && url.pathname === '/v1/sign_in_tokens') {
      const body = await readJsonOr400(request, response);
      if (!body) {
        return;
      }
      const userId = typeof body.user_id === 'string' ? body.user_id : '';
      if (!usersById.has(userId)) {
        sendError(request, response, 404, 'User not found.');
        return;
      }
      const expiresInSeconds =
        typeof body.expires_in_seconds === 'number' && body.expires_in_seconds > 0
          ? body.expires_in_seconds
          : 300;
      const token = prefixedId('tok');
      tickets.set(token, { userId, expiresAt: Date.now() + expiresInSeconds * 1000 });
      sendJson(request, response, 200, {
        object: 'sign_in_token',
        id: prefixedId('sign'),
        user_id: userId,
        token,
        status: 'pending',
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/v1/e2e/sign-in') {
      const body = await readJsonOr400(request, response);
      if (!body) {
        return;
      }
      const ticket = typeof body.ticket === 'string' ? body.ticket : '';
      const entry = tickets.get(ticket);
      tickets.delete(ticket);
      if (!entry || entry.expiresAt <= Date.now()) {
        sendError(request, response, 401, 'Invalid or expired sign-in ticket.');
        return;
      }
      const user = usersById.get(entry.userId);
      if (!user) {
        sendError(request, response, 404, 'User not found.');
        return;
      }
      const session: StoredSession = {
        id: prefixedId('sess'),
        userId: user.id,
      };
      sessions.set(session.id, session);
      sendJson(request, response, 200, mintSessionToken(session, user));
      return;
    }

    if (method === 'GET' && url.pathname === '/v1/e2e/session') {
      const current = decodeBearerSession(request);
      if (!current) {
        sendJson(request, response, 200, { signedIn: false });
        return;
      }
      sendJson(request, response, 200, {
        signedIn: true,
        sessionId: current.session.id,
        token: current.token,
        iat: current.claims.iat,
        claims: current.claims,
        user: clientUserJson(current.user),
      });
      return;
    }

    const sessionTokenMatch = /^\/v1\/e2e\/sessions\/([^/]+)\/token$/.exec(url.pathname);
    if (sessionTokenMatch && method === 'POST') {
      const sessionId = decodePathParamOr400(sessionTokenMatch[1], request, response);
      if (sessionId === null) {
        return;
      }
      const session = sessions.get(sessionId);
      const user = session ? usersById.get(session.userId) : undefined;
      if (!session || !user) {
        sendError(request, response, 404, 'Session not found.');
        return;
      }
      sendJson(request, response, 200, mintSessionToken(session, user));
      return;
    }

    if (method === 'POST' && url.pathname === '/v1/e2e/sign-out') {
      const body = await readJsonOr400(request, response);
      if (!body) {
        return;
      }
      if (typeof body.sessionId === 'string') {
        sessions.delete(body.sessionId);
      }
      sendJson(request, response, 200, { ok: true });
      return;
    }

    sendError(request, response, 404, 'Not found.');
  }

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        sendError(
          request,
          response,
          500,
          error instanceof Error ? error.message : 'Internal server error.',
        );
      }
    });
  });
  server.on('listening', resolveListeningState);

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const clerkPort = Number(process.argv[2]);
  const host = process.argv[3];
  const appPort = Number(process.argv[4]);
  if (
    !Number.isInteger(clerkPort) ||
    clerkPort <= 0 ||
    !host ||
    !Number.isInteger(appPort) ||
    appPort <= 0
  ) {
    console.error('Usage: node e2e/support/clerk-double.ts <clerkPort> <host> <appPort>');
    process.exit(1);
  }
  createClerkDouble({ host, appPort }).listen(clerkPort, '127.0.0.1');
}
