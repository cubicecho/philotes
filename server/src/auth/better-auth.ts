import { apiKey } from '@better-auth/api-key';
import { oidcPairingPlugins, type PinnedProvider } from '@cubicecho/better-auth-oidc-pairing';
import type { DB } from '@cubicecho/philotes-db';
import { accounts, apikeys, sessions, ssoProviders, users, verifications } from '@cubicecho/philotes-db/schema';
import { betterAuth, type SecondaryStorage } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { bearer, magicLink } from 'better-auth/plugins';
import { appUrl, authSecret, SESSION_STORE_MEMORY, serverUrl, sessionStore, smtpConfigured } from '../core/config.ts';
import { API_KEY_DEFAULTS, AUTH_DEFAULTS } from '../core/defaults.ts';
import { SECONDS_PER_MINUTE } from '../core/wire.ts';
import { claimFirstAdmin, mayChangeSignIn, openSetupWindow } from './admin.ts';
import { sendMagicLinkEmail } from './email.ts';
import { memoryStorage } from './session-store.ts';

// OIDC providers are @better-auth/sso rows, kept by @cubicecho/better-auth-oidc-pairing:
// the environment's (OIDC_ISSUER, passed as `pinned`) and any paired from a setup URL.
// A pairing is a row the plugin reads per sign-in, so the instance is built once, at
// boot, and never rebuilt.

/** What every API key starts with, so one is recognisable in a config file or a leak scan. */
export const API_KEY_PREFIX = 'phlt_';
/** better-auth's id for the magic-link plugin. */
const MAGIC_LINK_PLUGIN_ID = 'magic-link';
/** What Philotes asks providers to call it when it registers. */
const CLIENT_NAME = 'Philotes';
/** The app's page that spends the one-time token an OIDC sign-in ends with. */
const SIGNED_IN_PATH = '/auth/sso';
/** The login page, which reads `?error=` and says signing in failed. */
const FAILED_PATH = '/login';

/** What delivering one magic link is given. */
export interface MagicLink {
  email: string;
  /** The link to the app, with the token in its query. */
  url: string;
  token: string;
}

/** Overrides for tests. Production uses the defaults. */
export interface AuthOptions {
  /**
   * Signing secret.
   *
   * @defaultValue `authSecret()`
   */
  secret?: string;
  /**
   * Delivers a magic link. Tests pass a fake that captures it.
   *
   * @defaultValue `sendMagicLinkEmail` when SMTP is configured, otherwise magic links are off
   */
  sendMagicLink?: (link: MagicLink) => Promise<void>;
  /**
   * The provider set in the environment, or null for none, which removes one written before. Left out, the
   * environment's provider row is not touched at all: only the instance `index.ts` builds passes it, so an
   * instance built for anything else (a schema, a test) can never delete the real one's row. Every instance
   * on one database must agree on it.
   *
   * @defaultValue left out
   */
  pinned?: PinnedProvider | null;
  /**
   * When the server started, which opens the setup window (auth/admin.ts). `index.ts` passes the time it
   * captured at boot; a test passes one long ago to play an instance whose window has closed.
   *
   * @defaultValue now
   */
  startedAt?: Date;
  /**
   * Where sessions are kept outside the database, or null for the database.
   *
   * @defaultValue `defaultSessionStorage()`
   */
  sessionStorage?: SecondaryStorage | null;
}

/**
 * Builds the session store `SESSION_STORE` asks for.
 *
 * @returns A fresh in-memory store for `memory`, or null for the database.
 */
export function defaultSessionStorage(): SecondaryStorage | null {
  return sessionStore() === SESSION_STORE_MEMORY ? memoryStorage() : null;
}

/**
 * Builds the better-auth instance. Server code calls `auth.api.*`, and no REST routes are mounted
 * but the two OIDC redirects (http/sso.ts).
 *
 * @param db - Database client.
 * @param [opts] - Test overrides.
 * @returns The auth instance, with the setup window its pairing rule is checked against.
 */
export function createAuth(
  db: DB,
  {
    secret = authSecret(),
    sendMagicLink,
    pinned,
    startedAt = new Date(),
    sessionStorage = defaultSessionStorage(),
  }: AuthOptions = {},
) {
  const smtpDelivery = smtpConfigured() ? sendMagicLinkEmail : undefined;
  const deliver = sendMagicLink ?? smtpDelivery;
  const setupWindow = openSetupWindow(startedAt);
  const magicLinkPlugins =
    deliver === undefined
      ? []
      : [
          magicLink({
            // better-auth takes seconds.
            expiresIn: AUTH_DEFAULTS.magicLinkTtlMinutes * SECONDS_PER_MINUTE,
            storeToken: 'hashed',
            // Links go to the app, which calls verifyMagicLink. The REST verify route isn't mounted.
            sendMagicLink: ({ email, token }) =>
              deliver({ email, token, url: `${appUrl()}/auth/verify?token=${encodeURIComponent(token)}` }),
          }),
        ];

  const auth = betterAuth({
    // The rc drizzle instance is keyed by relations, so the adapter can't discover tables itself.
    database: drizzleAdapter(db, {
      provider: 'pg',
      schema: {
        user: users,
        session: sessions,
        account: accounts,
        verification: verifications,
        apikey: apikeys,
        ssoProvider: ssoProviders,
      },
    }),
    secret,
    // The OIDC routes are served here (http/sso.ts), which in development is not the app's origin.
    baseURL: serverUrl(),
    // So a sign-in may finish on the app's pages when they are another origin.
    trustedOrigins: [new URL(appUrl()).origin],
    advanced: { database: { generateId: 'uuid' } },
    ...(sessionStorage === null ? {} : { secondaryStorage: sessionStorage }),
    emailAndPassword: { enabled: true },
    // Every way an account is made (a password, a link, SECURE_LOCAL_NET, OIDC) goes through
    // better-auth's adapter, so this is the one place the first one becomes the admin.
    databaseHooks: { user: { create: { after: async (user) => claimFirstAdmin(db, user.id) } } },
    // Where an OIDC callback goes when it cannot tell where the sign-in came from:
    // the login page, which says so, rather than better-auth's own error page.
    onAPIError: { errorURL: `${appUrl()}${FAILED_PATH}` },
    plugins: [
      // bearer: mutations return the raw token, and clients send it back as `Authorization: Bearer`.
      bearer(),
      // OIDC providers: the environment's, and any paired from a setup URL in the app. A sign-in
      // ends on /auth/sso with a one-time token, which the app spends over GraphQL
      // (verifyOneTimeToken), so the session never rides in a URL or a cookie. An address a
      // provider vouches for signs in to the account that has it, even one Philotes never checked
      // itself (made with a password or under SECURE_LOCAL_NET): the plugin's default.
      ...oidcPairingPlugins({
        clientName: CLIENT_NAME,
        canPair: ({ userId }) => mayChangeSignIn(db, userId, setupWindow),
        // Only when the caller said: an instance that leaves it out must not touch the environment's row.
        ...(pinned === undefined ? {} : { pinned }),
        // Absolute: in development the app is not on this server's origin.
        signedInURL: `${appUrl()}${SIGNED_IN_PATH}`,
        errorURL: `${appUrl()}${FAILED_PATH}`,
        settings: {
          handOffTokenTtlMinutes: AUTH_DEFAULTS.oneTimeTokenTtlMinutes,
          providerTimeoutMs: AUTH_DEFAULTS.oidcPairingTimeoutMs,
          providerName: AUTH_DEFAULTS.oidcName,
          maxPairedProviders: AUTH_DEFAULTS.oidcMaxProviders,
        },
      }),
      ...magicLinkPlugins,
      apiKey({
        defaultPrefix: API_KEY_PREFIX,
        startingCharactersConfig: { charactersLength: API_KEY_PREFIX.length + API_KEY_DEFAULTS.shownCharacters },
      }),
    ],
  });
  // The window travels with the instance whose `canPair` it decides, so what the login page is told
  // about it (sso/resolvers.ts) can never be another window than the one pairing is checked against.
  return Object.assign(auth, { setupWindow });
}
/** The better-auth instance `createAuth` builds, plugins included, and its setup window. */
export type Auth = ReturnType<typeof createAuth>;

/**
 * Whether this instance emails sign-in links.
 *
 * @param auth - The auth instance.
 * @returns True when it was built with a way to deliver them.
 */
export function sendsMagicLinks(auth: Auth): boolean {
  return auth.options.plugins.some((plugin) => plugin.id === MAGIC_LINK_PLUGIN_ID);
}

/**
 * Reads who a request's session belongs to.
 *
 * @param auth - The auth instance.
 * @param headers - The request's headers, carrying `Authorization: Bearer`.
 * @returns The user's id, or null when there is no live session.
 */
export async function sessionUserId(auth: Auth, headers: Headers): Promise<string | null> {
  const session = await auth.api.getSession({ headers });
  return session?.user.id ?? null;
}
