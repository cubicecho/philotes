import type { Server } from 'node:http';
import { oidcSettings, ssoProviders } from '@cubicecho/philotes-db/schema';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRateLimiter } from '../../auth/rate-limit.ts';
import { HttpStatus } from '../../core/wire.ts';
import { createApp } from '../../http/app.ts';
import { SSO_CALLBACK_PATH, ssoSignInPath } from '../../http/sso.ts';
import { movePairing, PairingMove } from '../../sso/migrate.ts';
import { closeTestDb, createTestAuth, createTestDb, portOf, resetTestDb, type TestDb } from '../helpers.ts';
import { CLIENT_ID, CLIENT_SECRET, type FakeProvider, REGISTRATION_TOKEN, startFakeProvider } from './fake-provider.ts';

// Moving a pairing kept the old way (`oidc_settings`, signed in through
// genericOAuth on /api/auth/callback/oidc) to the pairing plugin's providers.

/** Where the server was reached when it was paired: SERVER_URL, which the move keeps. */
const SERVER_URL = 'http://nas.lan:3000';

let db: TestDb;
let provider: FakeProvider;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await closeTestDb(db);
});

beforeEach(async () => {
  await resetTestDb(db);
  provider = await startFakeProvider();
  provider.redirectUris = [`${SERVER_URL}/api/auth/callback/oidc`];
  vi.stubEnv('SERVER_URL', SERVER_URL);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await provider.close();
});

/**
 * Keeps a pairing the way the release before this one did.
 *
 * @param [overrides] - Columns to change.
 */
async function seedPairing(overrides: Partial<typeof oidcSettings.$inferInsert> = {}): Promise<void> {
  await db.insert(oidcSettings).values({
    issuer: provider.issuer,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    clientAuth: 'client_secret_basic',
    name: 'heautou',
    registrationAccessToken: REGISTRATION_TOKEN,
    registrationClientUri: `${provider.issuer}/reg/${CLIENT_ID}`,
    ...overrides,
  });
}

describe('movePairing', () => {
  it('does nothing without a pairing', async () => {
    expect(await movePairing(db)).toEqual({ move: PairingMove.None });
  });

  it('moves the client to the new callback under SERVER_URL, and keeps the provider', async () => {
    await seedPairing();
    expect(await movePairing(db)).toEqual({ move: PairingMove.Moved, providerId: 'heautou' });
    expect(provider.redirectUris).toEqual([`${SERVER_URL}${SSO_CALLBACK_PATH}/heautou`]);
    expect(await db.select().from(oidcSettings)).toEqual([]);
    expect(await db.select().from(ssoProviders)).toEqual([
      expect.objectContaining({
        providerId: 'heautou',
        issuer: provider.issuer,
        name: 'heautou',
        source: 'paired',
        registrationAccessToken: REGISTRATION_TOKEN,
        userId: null,
      }),
    ]);
  });

  it('keeps an environment provider beside the moved one', async () => {
    await seedPairing({ name: 'oidc' });
    // `oidc` is the environment's id, so the moved pairing takes another.
    const result = await movePairing(db);
    expect(result.move).toBe(PairingMove.Moved);
    expect(result.providerId).not.toBe('oidc');
  });

  it('leaves a moved provider signing in on an instance built after it', async () => {
    await seedPairing();
    await movePairing(db);
    const auth = createTestAuth(db).auth;
    const outer = express();
    const server = await new Promise<Server>((resolve) => {
      const listening = outer.listen(0, '127.0.0.1', () => resolve(listening));
    });
    outer.use(createApp({ db, auth, limiter: createRateLimiter() }));
    try {
      const start = await fetch(`http://127.0.0.1:${portOf(server)}${ssoSignInPath('heautou')}`, {
        redirect: 'manual',
      });
      expect(start.status).toBe(HttpStatus.Found);
      // The authorize step accepts only a registered client and redirect URI.
      expect(provider.authorize(start.headers.get('location') ?? '').redirectUri).toBe(
        `${SERVER_URL}${SSO_CALLBACK_PATH}/heautou`,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('drops a pairing the provider no longer lets the instance change, to be paired again', async () => {
    await seedPairing({ registrationAccessToken: 'rat-stale' });
    const result = await movePairing(db);
    expect(result).toMatchObject({ move: PairingMove.Dropped, reason: expect.stringMatching(/paired again/) });
    expect(await db.select().from(oidcSettings)).toEqual([]);
    expect(await db.select().from(ssoProviders)).toEqual([]);
  });

  it('drops a public client, deleting it at the provider, since sign-in needs a secret now', async () => {
    await seedPairing({ clientSecret: null });
    const result = await movePairing(db);
    expect(result).toMatchObject({ move: PairingMove.Dropped, reason: expect.stringMatching(/public client/) });
    expect(provider.deletions).toEqual([`Bearer ${REGISTRATION_TOKEN}`]);
    expect(await db.select().from(oidcSettings)).toEqual([]);
    expect(await db.select().from(ssoProviders)).toEqual([]);
  });

  it('keeps the pairing for the next start when the provider cannot be reached', async () => {
    await seedPairing();
    await provider.close();
    const result = await movePairing(db, { providerTimeoutMs: 1000 });
    expect(result.move).toBe(PairingMove.Deferred);
    expect(await db.select().from(oidcSettings)).toHaveLength(1);
    expect(await db.select().from(ssoProviders)).toEqual([]);
  });
});
