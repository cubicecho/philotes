import type { Server } from 'node:http';
import { PairingFailure, type PinnedProvider } from '@cubicecho/better-auth-oidc-pairing';
import * as dbSchema from '@cubicecho/philotes-db/schema';
import { eq } from 'drizzle-orm';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isAdmin, isSetupWindowOpen, mayChangeSignIn, openSetupWindow } from '../../auth/admin.ts';
import type { Auth } from '../../auth/better-auth.ts';
import { createRateLimiter } from '../../auth/rate-limit.ts';
import { AUTH_DEFAULTS } from '../../core/defaults.ts';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus, MS_PER_MINUTE } from '../../core/wire.ts';
import { createApp } from '../../http/app.ts';
import { SSO_CALLBACK_PATH, ssoSignInPath } from '../../http/sso.ts';
import { SETUP_WINDOW_CLOSED, SsoSource } from '../../sso/resolvers.ts';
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
import { CLIENT_ID, type FakeProvider, REGISTRATION_TOKEN, startFakeProvider } from './fake-provider.ts';

// Pairing with a provider by pasting a setup URL, through the app's GraphQL and
// the pairing plugin, against a stand-in for heautou's Dynamic Client Registration.

const SETUP = `query {
  ssoSetup { canPair maxProviders setupWindowEndsAt providers { providerId name source issuer redirectUri } }
}`;
const PAIR = 'mutation ($url: String!) { pairSso(setupUrl: $url) { canPair providers { providerId name source } } }';
const UNPAIR = 'mutation ($id: String!) { unpairSso(providerId: $id) { providers { providerId } } }';
const CONFIG = '{ authConfig { ssoProviders { providerId name signInPath } } }';

/** One provider as `ssoSetup` lists it. */
interface ProviderSetup {
  providerId: string;
  name: string;
  source: string;
  issuer: string | null;
  redirectUri: string;
}
/** What SETUP answers. */
type SetupData = {
  ssoSetup: { canPair: boolean; maxProviders: number; setupWindowEndsAt: string | null; providers: ProviderSetup[] };
};
/** What PAIR answers. */
type PairData = { pairSso: { canPair: boolean; providers: { providerId: string; name: string; source: string }[] } };
/** What UNPAIR answers. */
type UnpairData = { unpairSso: { providers: { providerId: string }[] } };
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
  // createApp builds the routes before it listens, and SERVER_URL has to name the port it ends up on.
  const outer = express();
  appServer = await new Promise<Server>((resolve) => {
    const listening = outer.listen(0, '127.0.0.1', () => resolve(listening));
  });
  appUrl = `http://127.0.0.1:${portOf(appServer)}`;
  // The redirect URI registered with the provider is built from SERVER_URL; the login page from APP_URL.
  vi.stubEnv('APP_URL', appUrl);
  vi.stubEnv('SERVER_URL', appUrl);
  auth = createTestAuth(db).auth;
  outer.use(createApp({ db, auth, limiter: createRateLimiter() }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await provider.close();
});

/**
 * Makes a client signed in as a user, with a real session, which is what the pairing plugin reads the caller from.
 *
 * @param [userId] - Who is calling. Nobody by default.
 * @param [as] - The auth instance the session is made on and the client uses.
 * @returns The client.
 */
async function client(userId: string | null = null, as = auth) {
  const token = userId === null ? null : await createSessionToken(as, userId);
  const headers = new Headers(token === null ? {} : { authorization: `Bearer ${token}` });
  return createClient(db, userId, { auth: as, headers });
}

/**
 * Runs an operation that must fail once.
 *
 * @param operation - The operation.
 * @param variables - Its variables.
 * @param [userId] - Who is calling.
 * @param [as] - The auth instance.
 * @returns The error's message beside its extensions.
 */
async function errorOf(operation: string, variables: Record<string, unknown>, userId: string | null = null, as = auth) {
  const result = await (await client(userId, as)).run(operation, variables);
  expect(result.errors).toHaveLength(1);
  const [error] = result.errors ?? [];
  return { message: error?.message, ...error?.extensions };
}

/**
 * Pairs, expecting one error.
 *
 * @param url - The setup URL.
 * @param [userId] - Who is calling.
 * @param [as] - The auth instance.
 * @returns The error's message beside its extensions.
 */
function pairError(url: string, userId: string | null = null, as = auth) {
  return errorOf(PAIR, { url }, userId, as);
}

/**
 * Lists the providers `ssoSetup` answers with.
 *
 * @param [userId] - Who is asking.
 * @returns The providers.
 */
async function providers(userId: string | null = null): Promise<ProviderSetup[]> {
  return (await (await client(userId)).expectOk<SetupData>(SETUP)).ssoSetup.providers;
}

/**
 * Builds an auth instance whose server started longer ago than the setup window lasts.
 *
 * @returns The instance.
 */
function lateAuth(): Auth {
  const startedAt = new Date(Date.now() - (AUTH_DEFAULTS.ssoSetupWindowMinutes + 1) * MS_PER_MINUTE);
  return createTestAuth(db, { startedAt }).auth;
}

/**
 * Creates the instance's admin.
 *
 * @param email - Their address.
 * @returns Their id.
 */
async function makeAdmin(email: string): Promise<string> {
  const id = await createUser(db, email);
  await db.update(dbSchema.users).set({ isAdmin: true }).where(eq(dbSchema.users.id, id));
  return id;
}

describe('pairSso', () => {
  it('registers Philotes and puts the button on the login page without a restart', async () => {
    expect((await (await client()).expectOk<ConfigData>(CONFIG)).authConfig.ssoProviders).toEqual([]);
    expect((await (await client()).expectOk<SetupData>(SETUP)).ssoSetup).toMatchObject({
      providers: [],
      canPair: true,
      maxProviders: AUTH_DEFAULTS.oidcMaxProviders,
    });

    const data = await (await client()).expectOk<PairData>(PAIR, { url: provider.setupUrl() });
    expect(data.pairSso).toEqual({
      canPair: true,
      providers: [{ providerId: 'heautou', name: 'heautou', source: SsoSource.Paired }],
    });

    expect(provider.registrations).toHaveLength(1);
    const [registration] = provider.registrations;
    expect(registration?.body).toEqual({
      client_name: 'Philotes',
      redirect_uris: [`${appUrl}${SSO_CALLBACK_PATH}/heautou`],
      token_endpoint_auth_method: 'client_secret_basic',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    });
    expect(await providers()).toEqual([
      {
        providerId: 'heautou',
        name: 'heautou',
        source: SsoSource.Paired,
        issuer: provider.issuer,
        redirectUri: `${appUrl}${SSO_CALLBACK_PATH}/heautou`,
      },
    ]);
    expect((await (await client()).expectOk<ConfigData>(CONFIG)).authConfig.ssoProviders).toEqual([
      { providerId: 'heautou', name: 'heautou', signInPath: ssoSignInPath('heautou') },
    ]);

    // The running server's sign-in now goes to the provider, as the new client.
    const start = await fetch(`${appUrl}${ssoSignInPath('heautou')}`, { redirect: 'manual' });
    expect(start.status).toBe(HttpStatus.Found);
    const authorize = new URL(start.headers.get('location') ?? '');
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${provider.issuer}/auth`);
    expect(authorize.searchParams.get('client_id')).toBe(CLIENT_ID);
  });

  it('says a used or expired setup URL is spent, and keeps nothing', async () => {
    const error = await pairError(provider.setupUrl('iat-used'));
    expect(error).toMatchObject({ code: ErrorCode.BadUserInput, reason: PairingFailure.Expired });
    expect(error.message).toMatch(/new one/);
    expect(await providers()).toEqual([]);
  });

  it('passes on why the provider refused the registration', async () => {
    provider.answer = 'badRedirect';
    const error = await pairError(provider.setupUrl());
    expect(error).toMatchObject({ code: ErrorCode.BadUserInput, reason: PairingFailure.Refused });
    expect(error.message).toMatch(/redirect_uris must use https/);
  });

  it('says when the provider is rate limiting', async () => {
    provider.answer = 'rateLimited';
    expect(await pairError(provider.setupUrl())).toMatchObject({
      code: ErrorCode.TooManyRequests,
      reason: PairingFailure.RateLimited,
    });
  });

  it('refuses a discovery document that names another issuer, before sending the token', async () => {
    provider.claimedIssuer = 'https://evil.example.com/oidc';
    expect(await pairError(provider.setupUrl())).toMatchObject({
      code: ErrorCode.BadUserInput,
      reason: PairingFailure.NotAProvider,
    });
    expect(provider.registrations).toHaveLength(0);
  });

  it('says when nothing answers at the URL', async () => {
    expect(await pairError('http://127.0.0.1:1/oidc#setup=abc')).toMatchObject({
      reason: PairingFailure.NotAProvider,
    });
  });

  it('says when the provider cannot pair, and refuses an empty URL', async () => {
    provider.canRegister = false;
    expect(await pairError(provider.setupUrl())).toMatchObject({ reason: PairingFailure.NoRegistration });
    expect(await pairError('  ')).toMatchObject({ code: ErrorCode.BadUserInput, reason: PairingFailure.BadUrl });
  });

  it('will not pair the same issuer twice', async () => {
    await (await client()).expectOk<PairData>(PAIR, { url: provider.setupUrl() });
    expect(await pairError(provider.setupUrl(undefined, 'again'))).toMatchObject({
      code: ErrorCode.Conflict,
      reason: 'ALREADY_PAIRED',
    });
    expect(provider.registrations).toHaveLength(1);
  });

  it('pairs a second provider beside the first, and the login page offers both', async () => {
    const second = await startFakeProvider();
    try {
      await (await client()).expectOk<PairData>(PAIR, { url: provider.setupUrl() });
      const data = await (await client()).expectOk<PairData>(PAIR, { url: second.setupUrl(undefined, 'keycloak') });
      expect(data.pairSso.providers.map((each) => each.providerId).sort()).toEqual(['heautou', 'keycloak']);
      const { ssoProviders: offered } = (await (await client()).expectOk<ConfigData>(CONFIG)).authConfig;
      expect(offered).toHaveLength(2);
      expect(offered).toContainEqual({
        providerId: 'keycloak',
        name: 'keycloak',
        signInPath: ssoSignInPath('keycloak'),
      });
    } finally {
      await second.close();
    }
  });

  it(`refuses a provider past the limit of ${AUTH_DEFAULTS.oidcMaxProviders}`, async () => {
    const others = await Promise.all(
      Array.from({ length: AUTH_DEFAULTS.oidcMaxProviders - 1 }, () => startFakeProvider()),
    );
    try {
      for (const [index, each] of [provider, ...others].entries()) {
        await (await client()).expectOk<PairData>(PAIR, { url: each.setupUrl(undefined, `provider-${index}`) });
      }
      // Refused before anything is asked of the provider, so nothing has to answer at this one.
      expect(await pairError('http://127.0.0.1:1/oidc#setup=abc')).toMatchObject({
        code: ErrorCode.Conflict,
        reason: 'TOO_MANY_PROVIDERS',
      });
      expect(await providers()).toHaveLength(AUTH_DEFAULTS.oidcMaxProviders);
    } finally {
      await Promise.all(others.map((each) => each.close()));
    }
  });
});

describe('who may pair', () => {
  it('is anyone while there are no accounts and the setup window is open', async () => {
    const { ssoSetup } = await (await client()).expectOk<SetupData>(SETUP);
    expect(ssoSetup.canPair).toBe(true);
    expect(new Date(ssoSetup.setupWindowEndsAt ?? '').getTime()).toBe(auth.setupWindow.endsAt.getTime());
  });

  it('is nobody signed out once the setup window has closed, and says what to do instead', async () => {
    const late = lateAuth();
    const { ssoSetup } = await (await client(null, late)).expectOk<SetupData>(SETUP);
    expect(ssoSetup.canPair).toBe(false);
    expect(new Date(ssoSetup.setupWindowEndsAt ?? '').getTime()).toBe(late.setupWindow.endsAt.getTime());

    const error = await pairError(provider.setupUrl(), null, late);
    expect(error).toMatchObject({ code: ErrorCode.Forbidden, reason: SETUP_WINDOW_CLOSED });
    expect(error.message).toMatch(/Restart the server/);
    expect(error.message).toMatch(/Settings/);
    expect(provider.registrations).toHaveLength(0);
  });

  it('is only the admin once anyone has an account, at any time', async () => {
    const admin = await makeAdmin('admin@example.com');
    const member = await createUser(db, 'member@example.com');

    const signedOut = (await (await client()).expectOk<SetupData>(SETUP)).ssoSetup;
    expect(signedOut).toMatchObject({ canPair: false, setupWindowEndsAt: null });
    expect((await (await client(member)).expectOk<SetupData>(SETUP)).ssoSetup.canPair).toBe(false);
    expect((await (await client(admin)).expectOk<SetupData>(SETUP)).ssoSetup.canPair).toBe(true);

    const refusal = await pairError(provider.setupUrl());
    expect(refusal).toMatchObject({ code: ErrorCode.Forbidden, reason: 'NOT_ALLOWED_TO_PAIR' });
    expect(refusal.message).toMatch(/Only the admin/);
    expect(await pairError(provider.setupUrl(), member)).toMatchObject({ code: ErrorCode.Forbidden });
    expect(provider.registrations).toHaveLength(0);

    // The window is only for an instance with no accounts: the admin pairs long after it closed.
    await (await client(admin, lateAuth())).expectOk<PairData>(PAIR, { url: provider.setupUrl() });
    expect(await providers(admin)).toMatchObject([{ source: SsoSource.Paired, issuer: provider.issuer }]);
    expect(await providers()).toMatchObject([{ issuer: null }]);
  });

  it('opens the window for the configured minutes from the start', async () => {
    const startedAt = new Date('2026-01-01T00:00:00Z');
    const window = openSetupWindow(startedAt);
    const minutes = AUTH_DEFAULTS.ssoSetupWindowMinutes;
    expect(window.endsAt.getTime() - startedAt.getTime()).toBe(minutes * MS_PER_MINUTE);
    expect(isSetupWindowOpen(window, new Date(window.endsAt.getTime() - 1))).toBe(true);
    expect(isSetupWindowOpen(window, window.endsAt)).toBe(false);
    expect(await mayChangeSignIn(db, null, window, startedAt)).toBe(true);
    expect(await mayChangeSignIn(db, null, window, window.endsAt)).toBe(false);
  });

  const TEST_SOURCE = { method: 'test' };

  it('makes the first account better-auth creates the admin, and no other', async () => {
    const internal = (await auth.$context).internalAdapter;
    const first = await internal.createUser(
      { email: 'first@example.com', name: 'first', emailVerified: true },
      TEST_SOURCE,
    );
    const second = await internal.createUser(
      { email: 'second@example.com', name: 'second', emailVerified: true },
      TEST_SOURCE,
    );
    expect(await isAdmin(db, first.id)).toBe(true);
    expect(await isAdmin(db, second.id)).toBe(false);
  });
});

describe('unpairSso', () => {
  it('deletes the client at the provider and takes the button away', async () => {
    const admin = await makeAdmin('admin@example.com');
    await (await client(admin)).expectOk<PairData>(PAIR, { url: provider.setupUrl() });

    const data = await (await client(admin)).expectOk<UnpairData>(UNPAIR, { id: 'heautou' });
    expect(data.unpairSso).toEqual({ providers: [] });
    expect(provider.deletions).toEqual([`Bearer ${REGISTRATION_TOKEN}`]);
    expect((await (await client(admin)).expectOk<ConfigData>(CONFIG)).authConfig.ssoProviders).toEqual([]);

    // With nothing paired, the sign-in route sends the browser back to the login page.
    const start = await fetch(`${appUrl}${ssoSignInPath('heautou')}`, { redirect: 'manual' });
    const location = new URL(start.headers.get('location') ?? '');
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('error')).toBeTruthy();
  });

  it('removes only the provider it names', async () => {
    const second = await startFakeProvider();
    try {
      const admin = await makeAdmin('admin@example.com');
      await (await client(admin)).expectOk<PairData>(PAIR, { url: provider.setupUrl() });
      await (await client(admin)).expectOk<PairData>(PAIR, { url: second.setupUrl(undefined, 'keycloak') });
      const data = await (await client(admin)).expectOk<UnpairData>(UNPAIR, { id: 'keycloak' });
      expect(data.unpairSso).toEqual({ providers: [{ providerId: 'heautou' }] });
      expect(provider.deletions).toEqual([]);
      expect(second.deletions).toHaveLength(1);
    } finally {
      await second.close();
    }
  });

  it('answers NOT_FOUND for an id no provider has', async () => {
    const admin = await makeAdmin('admin@example.com');
    expect(await errorOf(UNPAIR, { id: 'nothing' }, admin)).toMatchObject({
      code: ErrorCode.NotFound,
      reason: 'NO_SUCH_PROVIDER',
    });
  });

  it('counts a client the provider already removed as gone', async () => {
    const admin = await makeAdmin('admin@example.com');
    await (await client(admin)).expectOk<PairData>(PAIR, { url: provider.setupUrl() });
    provider.deleteStatus = HttpStatus.Unauthorized;
    await (await client(admin)).expectOk<UnpairData>(UNPAIR, { id: 'heautou' });
    expect(await providers(admin)).toEqual([]);
  });

  it('forgets the pairing even when the provider will not delete the client', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const admin = await makeAdmin('admin@example.com');
    await (await client(admin)).expectOk<PairData>(PAIR, { url: provider.setupUrl() });
    provider.deleteStatus = 500;
    await (await client(admin)).expectOk<UnpairData>(UNPAIR, { id: 'heautou' });
    expect(await providers(admin)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[sso]'));
  });

  it('is the admin’s once anyone has an account', async () => {
    await (await client()).expectOk<PairData>(PAIR, { url: provider.setupUrl() });
    await makeAdmin('admin@example.com');
    const member = await createUser(db, 'member@example.com');
    expect(await errorOf(UNPAIR, { id: 'heautou' }, member)).toMatchObject({ code: ErrorCode.Forbidden });
    expect(await providers()).toHaveLength(1);
  });
});

describe('a provider set in the environment', () => {
  /** What OIDC_ISSUER and friends would say. */
  const PINNED: PinnedProvider = {
    issuer: 'https://env.example.com/oidc',
    clientId: 'philotes',
    clientSecret: 'env-secret',
    clientAuth: 'client_secret_basic',
    name: 'Company SSO',
  };

  // The real instance passes the environment's provider as `pinned`; every instance on this database does
  // the same here, since each one writes or removes its row.
  beforeEach(() => {
    auth = createTestAuth(db, { pinned: PINNED }).auth;
  });

  it('is listed as the environment’s, and offered on the login page', async () => {
    expect(await providers()).toEqual([
      {
        providerId: 'oidc',
        name: 'Company SSO',
        source: SsoSource.Env,
        // Shown: nobody has an account yet and the window is open, so anyone may change sign-in.
        issuer: PINNED.issuer,
        redirectUri: `${appUrl}${SSO_CALLBACK_PATH}/oidc`,
      },
    ]);
    expect((await (await client()).expectOk<ConfigData>(CONFIG)).authConfig.ssoProviders).toEqual([
      { providerId: 'oidc', name: 'Company SSO', signInPath: ssoSignInPath('oidc') },
    ]);
  });

  it('cannot be unpaired from the app', async () => {
    const admin = await makeAdmin('admin@example.com');
    expect(await errorOf(UNPAIR, { id: 'oidc' }, admin)).toMatchObject({
      code: ErrorCode.Forbidden,
      reason: 'SET_BY_ENVIRONMENT',
    });
    expect(await providers(admin)).toMatchObject([{ providerId: 'oidc', issuer: PINNED.issuer }]);
  });

  it('leaves room for the paired providers beside it', async () => {
    await (await client()).expectOk<PairData>(PAIR, { url: provider.setupUrl() });
    expect((await providers()).map((each) => each.source).sort()).toEqual([SsoSource.Env, SsoSource.Paired]);
  });

  it('is removed once the environment no longer names it', async () => {
    expect(await providers()).toHaveLength(1);
    auth = createTestAuth(db, { pinned: null }).auth;
    expect(await providers()).toEqual([]);
  });
});
