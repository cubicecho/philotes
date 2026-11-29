import './core/preflight.ts';

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDatabase, db } from '@cubicecho/philotes-db';
import { waitForDatabase } from '@cubicecho/philotes-db/wait';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { hasUsers } from './auth/admin.ts';
import { createAuth } from './auth/better-auth.ts';
import {
  appUrl,
  avatarDir,
  dbConnectTimeoutMs,
  objectStorage,
  oidcConfig,
  oidcRedirectUri,
  port,
  secureLocalNet,
  serverUrl,
} from './core/config.ts';
import { errorMessage } from './core/errors.ts';
import { createApp } from './http/app.ts';
import { stopOnSignals } from './http/shutdown.ts';
import { createDiskAvatarStore } from './persons/avatar-store.ts';
import { createS3AvatarStore } from './persons/avatar-store-s3.ts';
import { movePairing, PairingMove } from './sso/migrate.ts';

/** Postgres's port, shown when DATABASE_URL names none. */
const DEFAULT_POSTGRES_PORT = '5432';
/** Every interface. The container's port mapping decides who can reach it. */
const LISTEN_HOST = '0.0.0.0';

// Captured first, before the database is waited for: the setup window (auth/admin.ts) runs from here.
const startedAt = new Date();
const __dirname = dirname(fileURLToPath(import.meta.url));

try {
  await waitForDatabase(db, { connectTimeoutMs: dbConnectTimeoutMs() });
} catch (error) {
  const { hostname, port: urlPort } = new URL(process.env.DATABASE_URL ?? '');
  const dbPort = urlPort === '' ? DEFAULT_POSTGRES_PORT : urlPort;
  console.error(`[db] cannot reach Postgres at ${hostname}:${dbPort}: ${errorMessage(error)}`);
  console.error('[db] check DATABASE_URL in .env, and that `npm run db:up` has started it.');
  process.exit(1);
}

// At boot, so `docker compose up` on a fresh volume is the whole install.
await migrate(db, { migrationsFolder: join(__dirname, '../../db/drizzle') });

if (secureLocalNet()) {
  console.warn('[auth] SECURE_LOCAL_NET is on: any email signs in without a link. Private networks only.');
}

const storage = objectStorage();
const avatarStore = storage === null ? createDiskAvatarStore(avatarDir()) : createS3AvatarStore(storage);
try {
  // Makes the directory, or the bucket when it is missing, so a fresh install needs no setup step.
  await avatarStore.prepare();
} catch (error) {
  const place = storage === null ? avatarDir() : `bucket "${storage.bucket}" at ${storage.endpoint}`;
  console.error(`[avatars] cannot use ${place}: ${errorMessage(error)}`);
  process.exit(1);
}
console.log(storage === null ? `[avatars] kept in ${avatarDir()}` : `[avatars] kept in bucket "${storage.bucket}"`);

// After migrate, and before the auth instance: a pairing kept the old way moves to the
// providers table, so the pairing plugin trusts it from the first request.
const pairing = await movePairing(db);
if (pairing.move === PairingMove.Moved) {
  console.log(`[sso] moved the paired OIDC provider to the providers table as "${pairing.providerId}"`);
} else if (pairing.move === PairingMove.Dropped) {
  console.warn(
    `[sso] the paired OIDC provider could not be moved, so it is unpaired: ${pairing.reason} Pair it again.`,
  );
} else if (pairing.move === PairingMove.Deferred) {
  console.warn(
    `[sso] the paired OIDC provider could not be moved yet (${pairing.reason}); trying again at the next start.`,
  );
}

// Only this instance passes the environment's provider: null removes one an earlier boot wrote.
const pinned = oidcConfig();
const auth = createAuth(db, { pinned, startedAt });
// Building the instance reads nothing. The pairing plugin writes the environment's provider and reads the
// providers table at its first request, so this one makes it now: a bad table stops the boot here.
await auth.api.listOidcProviders({ headers: new Headers() });
if (pinned !== null) {
  // The redirect URI is the one thing the operator has to copy into the provider, exactly.
  console.log(`[sso] sign-in with ${pinned.name} (${pinned.issuer}); register the redirect URI ${oidcRedirectUri()}`);
}
if ((await hasUsers(db)) === false) {
  const endsAt = auth.setupWindow.endsAt.toISOString();
  console.log(`[sso] nobody has signed up yet: a provider can be paired from the login page until ${endsAt}`);
}

const app = createApp({
  db,
  auth,
  avatarStore,
  staticDir: join(__dirname, '../../app/dist'),
});

const server = app.listen(port(), LISTEN_HOST, () => {
  console.log(`[server] ready at ${appUrl()}`);
  if (serverUrl() !== appUrl()) {
    console.log(`[server] browsers reach the API at ${serverUrl()}`);
  }
});
stopOnSignals(server, { after: closeDatabase });
