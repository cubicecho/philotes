import { mkdtemp, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PinnedProvider } from '@cubicecho/better-auth-oidc-pairing';
import * as dbSchema from '@cubicecho/philotes-db/schema';
import { eq } from 'drizzle-orm';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Auth } from '../../auth/better-auth.ts';
import { createRateLimiter } from '../../auth/rate-limit.ts';
import { oidcRedirectUri } from '../../core/config.ts';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus } from '../../core/wire.ts';
import { createApp } from '../../http/app.ts';
import { SSO_CALLBACK_PATH, ssoSignInPath } from '../../http/sso.ts';
import {
  closeTestDb,
  createClient,
  createSessionToken,
  createTestAuth,
  createTestDb,
  createUser,
  portOf,
  resetTestDb,
  type TestDb,
} from '../helpers.ts';
import { CLIENT_ID, CLIENT_SECRET, type FakeProvider, startFakeProvider } from '../sso/fake-provider.ts';

// The whole OIDC sign-in through the real app, against a stand-in provider that
// does what heautou (oidc-provider) does: discovery, a JWKS, a code flow with a
// client secret in a Basic header, PKCE, and a signed id token. The provider is
// paired first, through the app's GraphQL, as on a new instance; or set in the
// environment, as OIDC_ISSUER does.

const VERIFY = 'mutation ($token: String!) { verifyOneTimeToken(token: $token) { token user { id name } } }';
const CONFIG = '{ authConfig { ssoProviders { providerId name signInPath } } }';
const PAIR = 'mutation ($url: String!) { pairSso(setupUrl: $url) { providers { source } } }';
const ME = '{ me { id } }';
const PROVIDER_ID = 'heautou';

/** What VERIFY answers. */
type Verified = { verifyOneTimeToken: { token: string; user: { id: string; name: string | null } } };
/** What CONFIG answers. */
type ConfigData = { authConfig: { ssoProviders: { providerId: string; name: string; signInPath: string }[] } };

let db: TestDb;
let provider: FakeProvider;
let auth: Auth;
let appServer: Server;
let appUrl: string;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await closeTestDb(db);
});

beforeEach(async () => {
  await resetTestDb(db);
  provider = await startFakeProvider();
  // Logged refusals are expected here; keep them out of the run's output.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await startApp();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await provider.close();
});

/**
 * Starts the app.
 *
 * @param [pinned] - The environment's provider, as `index.ts` would pass it.
 */
async function startApp(pinned?: PinnedProvider): Promise<void> {
  // createApp builds the routes before it is listening, and SERVER_URL has to name
  // the port it ends up on, so the app is mounted into an outer one.
  const outer = express();
  appServer = await new Promise<Server>((resolve) => {
    const listening = outer.listen(0, '127.0.0.1', () => resolve(listening));
  });
  appUrl = `http://127.0.0.1:${portOf(appServer)}`;
  // One origin for both: better-auth builds its callback from SERVER_URL, and the plugin the app's pages from APP_URL.
  vi.stubEnv('APP_URL', appUrl);
  vi.stubEnv('SERVER_URL', appUrl);
  auth = createTestAuth(db, pinned === undefined ? {} : { pinned }).auth;
  // With a built client, so a route missing here would be answered by its SPA fallback, not a 404.
  const staticDir = await mkdtemp(join(tmpdir(), 'philotes-sso-'));
  await writeFile(join(staticDir, 'index.html'), '<!doctype html><title>Philotes</title>');
  outer.use(createApp({ db, auth, limiter: createRateLimiter(), staticDir }));
}

/**
 * Pairs the provider over HTTP, as the login page of a new instance, or the admin's Settings, does.
 *
 * @param [token] - The admin's session, once anyone has an account.
 */
async function pair(token?: string): Promise<void> {
  const response = await fetch(`${appUrl}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ query: PAIR, variables: { url: provider.setupUrl() } }),
  });
  expect(await response.json()).toEqual({ data: { pairSso: { providers: [{ source: 'PAIRED' }] } } });
}

/**
 * Reads the cookies a response set, as a request's Cookie header.
 *
 * @param response - The response.
 * @returns The header value.
 */
function cookiesFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
}

/**
 * Walks the browser through a sign-in: the start route, the provider, the callback.
 *
 * @param [tamper] - Changes the provider's redirect before the browser follows it.
 * @param [providerId] - Which provider's button was pressed.
 * @returns Where the callback sent the browser, and the callback's response.
 */
async function signIn(
  tamper?: (callback: URL) => void,
  providerId = PROVIDER_ID,
): Promise<{ location: URL; callback: Response }> {
  const start = await fetch(`${appUrl}${ssoSignInPath(providerId)}`, { redirect: 'manual' });
  expect(start.status).toBe(HttpStatus.Found);
  const authorizeUrl = start.headers.get('location') ?? '';
  expect(authorizeUrl.startsWith(`${provider.issuer}/auth?`)).toBe(true);

  const { code, state, redirectUri } = provider.authorize(authorizeUrl);
  expect(redirectUri).toBe(`${appUrl}${SSO_CALLBACK_PATH}/${providerId}`);
  const back = new URL(redirectUri);
  back.searchParams.set('code', code);
  back.searchParams.set('state', state);
  back.searchParams.set('iss', provider.issuer);
  tamper?.(back);
  const callback = await fetch(back, { redirect: 'manual', headers: { cookie: cookiesFrom(start) } });
  expect(callback.status).toBe(HttpStatus.Found);
  return { location: new URL(callback.headers.get('location') ?? ''), callback };
}

/**
 * Spends a one-time token.
 *
 * @param token - The token from `/auth/sso?token=`.
 * @returns The raw result.
 */
function verify(token: string) {
  return createClient(db, null, { auth }).run(VERIFY, { token });
}

describe('OIDC sign-in', () => {
  it('lands on /auth/sso with a one-time token the app swaps for a session', async () => {
    await pair();
    const { location, callback } = await signIn();
    expect(location.origin + location.pathname).toBe(`${appUrl}/auth/sso`);
    // The session goes to the app as a bearer token, never as a cookie or a header on the redirect.
    expect(callback.headers.getSetCookie().some((cookie) => cookie.includes('session_token'))).toBe(false);
    expect(callback.headers.get('set-auth-token')).toBeNull();

    const token = location.searchParams.get('token') ?? '';
    const result = await verify(token);
    expect(result.errors).toBeUndefined();
    const session = (result.data as Verified).verifyOneTimeToken;
    expect(session.user.name).toBe('Ada');
    const headers = new Headers({ authorization: `Bearer ${session.token}` });
    const me = await createClient(db, session.user.id, { auth, headers }).expectOk<{ me: { id: string } }>(ME);
    expect(me.me.id).toBe(session.user.id);

    // Spent, and a spent token is bad input, not a signed-out session.
    await createClient(db, null, { auth }).expectError(ErrorCode.BadUserInput, VERIFY, { token });
  });

  it('signs an existing account in by the address the provider vouches for', async () => {
    const existing = await createUser(db, 'ada@example.com');
    // An account exists, so pairing is the admin's.
    await db.update(dbSchema.users).set({ isAdmin: true }).where(eq(dbSchema.users.id, existing));
    await pair(await createSessionToken(auth, existing));
    const { location } = await signIn();
    const result = await verify(location.searchParams.get('token') ?? '');
    expect((result.data as Verified).verifyOneTimeToken.user.id).toBe(existing);
  });

  it('names a new account from preferred_username when the provider sends no name', async () => {
    await pair();
    provider.profile = { sub: 'u2', email: 'bob@example.com', preferred_username: 'bobby' };
    const { location } = await signIn();
    const result = await verify(location.searchParams.get('token') ?? '');
    expect((result.data as Verified).verifyOneTimeToken.user.name).toBe('bobby');
  });

  it("names a new account from the address's local part when the provider sends no name or username", async () => {
    await pair();
    provider.profile = { sub: 'u2', email: 'bob@example.com' };
    const { location } = await signIn();
    const result = await verify(location.searchParams.get('token') ?? '');
    expect((result.data as Verified).verifyOneTimeToken.user.name).toBe('bob');
  });

  it('sends a user with no address back to the login page', async () => {
    await pair();
    provider.profile = { sub: 'u3', name: 'No Mail' };
    const { location } = await signIn();
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('error')).toBeTruthy();
    expect(location.searchParams.get('token')).toBeNull();
  });

  it('refuses a callback whose state does not match', async () => {
    await pair();
    const { location } = await signIn((back) => back.searchParams.set('state', 'forged'));
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('error')).toBeTruthy();
    expect(location.searchParams.get('token')).toBeNull();
  });

  it('sends the browser back to the login page for a provider there is not', async () => {
    const start = await fetch(`${appUrl}${ssoSignInPath('nothing')}`, { redirect: 'manual' });
    expect(start.status).toBe(HttpStatus.Found);
    const location = new URL(start.headers.get('location') ?? '');
    expect(location.origin + location.pathname).toBe(`${appUrl}/login`);
    expect(location.searchParams.get('error')).toBeTruthy();
  });
});

describe('a provider set in the environment', () => {
  beforeEach(async () => {
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    // The operator registered the redirect URI the server printed at boot.
    await startApp({
      issuer: provider.issuer,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      clientAuth: 'client_secret_basic',
      name: 'Company SSO',
    });
    provider.redirectUris = [oidcRedirectUri()];
  });

  it('registers on the callback the boot log names', () => {
    expect(oidcRedirectUri()).toBe(`${appUrl}${SSO_CALLBACK_PATH}/oidc`);
  });

  it('is offered on the login page, and signs in', async () => {
    const data = await createClient(db, null, { auth }).expectOk<ConfigData>(CONFIG);
    expect(data.authConfig.ssoProviders).toEqual([
      { providerId: 'oidc', name: 'Company SSO', signInPath: ssoSignInPath('oidc') },
    ]);
    const { location } = await signIn(undefined, 'oidc');
    expect(location.origin + location.pathname).toBe(`${appUrl}/auth/sso`);
    const result = await verify(location.searchParams.get('token') ?? '');
    expect((result.data as Verified).verifyOneTimeToken.user.name).toBe('Ada');
  });
});

describe('authConfig.ssoProviders', () => {
  it('is empty without a provider', async () => {
    const data = await createClient(db, null, { auth }).expectOk<ConfigData>(CONFIG);
    expect(data.authConfig.ssoProviders).toEqual([]);
  });

  it('names the paired provider and where to start', async () => {
    await pair();
    const data = await createClient(db, null, { auth }).expectOk<ConfigData>(CONFIG);
    expect(data.authConfig.ssoProviders).toEqual([
      { providerId: PROVIDER_ID, name: 'heautou', signInPath: ssoSignInPath(PROVIDER_ID) },
    ]);
  });
});
