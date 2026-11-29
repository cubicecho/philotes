import {
  ClientAuthMethod,
  DeleteOutcome,
  deleteClient,
  discover,
  PairingError,
  PairingFailure,
  pairedProviderRow,
  providerIdFor,
  type RegisteredClient,
  updateClientRedirect,
} from '@cubicecho/better-auth-oidc-pairing';
import type { DB } from '@cubicecho/philotes-db';
import { oidcSettings, ssoProviders } from '@cubicecho/philotes-db/schema';
import { serverUrl } from '../core/config.ts';
import { AUTH_DEFAULTS } from '../core/defaults.ts';
import { SSO_CALLBACK_PATH } from '../http/sso.ts';

// Moving a pairing from `oidc_settings` (one provider, signed in through
// better-auth's genericOAuth) to `sso_providers`, where the pairing plugin keeps
// providers. It runs at boot, before the auth instance is built, so the plugin
// trusts the moved provider from its first request.
//
// The provider registered the old callback, `/api/auth/callback/oidc`, so the
// client is moved to the new one at the provider first (RFC 7592), under
// SERVER_URL as the old one was. A provider that refuses leaves the instance to pair again; one
// that cannot be reached keeps the old row, for the next boot to try again.
//
// A pairing with no client secret was a public client, which @better-auth/sso
// cannot sign in with, so it is dropped (and its client deleted at the provider,
// where it can be) for the instance to pair again.
//
// An environment provider (OIDC_ISSUER) is the plugin's `oidc` row, so an instance
// with both keeps both: the moved pairing takes an id of its own.

/** The failures that will not change by trying again: the pairing has to be made anew. */
const FINAL_FAILURES: readonly PairingFailure[] = [
  PairingFailure.Expired,
  PairingFailure.NotManaged,
  PairingFailure.Refused,
  PairingFailure.NoRegistration,
];

/** Why a public client is dropped rather than moved. */
const PUBLIC_CLIENT_REASON = 'It was a public client, with no client secret, which sign-in no longer supports.';

/** What moving the pairing did. */
export const PairingMove = {
  /** There was nothing to move. */
  None: 'NONE',
  /** The pairing is a provider row now. */
  Moved: 'MOVED',
  /** The pairing could not be moved (the provider refused, or it had no secret), so it is gone. */
  Dropped: 'DROPPED',
  /** The provider could not be reached. The old row stays, and the next boot tries again. */
  Deferred: 'DEFERRED',
} as const;
/** One of the values in `PairingMove`. */
export type PairingMove = (typeof PairingMove)[keyof typeof PairingMove];

/** What `movePairing` did, with the moved provider's id or why it was not moved. */
export interface PairingMoveResult {
  move: PairingMove;
  providerId?: string;
  reason?: string;
}

/**
 * Moves the pairing in `oidc_settings`, if there is one, to `sso_providers`.
 *
 * @param db - The database. Migrations must have run.
 * @param [overrides] - Settings for the provider calls, for tests.
 * @returns What it did.
 */
export async function movePairing(db: DB, overrides: { providerTimeoutMs?: number } = {}): Promise<PairingMoveResult> {
  const [row] = await db.select().from(oidcSettings).limit(1);
  if (row === undefined) {
    return { move: PairingMove.None };
  }
  const settings = { providerTimeoutMs: overrides.providerTimeoutMs ?? AUTH_DEFAULTS.oidcPairingTimeoutMs };
  const client: RegisteredClient = {
    issuer: row.issuer,
    clientId: row.clientId,
    clientSecret: row.clientSecret,
    clientAuth: row.clientAuth === ClientAuthMethod.Post ? ClientAuthMethod.Post : ClientAuthMethod.Basic,
    registrationAccessToken: row.registrationAccessToken,
    registrationClientUri: row.registrationClientUri,
  };
  if (row.clientSecret === null) {
    const outcome = await deleteClient(client, settings);
    await db.delete(oidcSettings);
    const isGone = outcome === DeleteOutcome.Removed || outcome === DeleteOutcome.AlreadyGone;
    const atProvider = isGone ? '' : ` Its client is still registered at ${row.issuer}; remove it there.`;
    return { move: PairingMove.Dropped, reason: `${PUBLIC_CLIENT_REASON}${atProvider}` };
  }
  const taken = await db.select({ providerId: ssoProviders.providerId }).from(ssoProviders);
  const providerId = providerIdFor(
    row.name,
    taken.map((provider) => provider.providerId),
  );
  try {
    const provider = await discover(row.issuer, settings);
    // sso sends the callback under better-auth's base URL, SERVER_URL, so that is where it has to be registered.
    const redirectUri = `${serverUrl()}${SSO_CALLBACK_PATH}/${providerId}`;
    const moved = await updateClientRedirect(client, redirectUri, settings);
    const { clientSecret } = moved;
    if (clientSecret === null) {
      throw new PairingError(PairingFailure.Refused, 'The provider holds no client secret for this pairing.');
    }
    await db.transaction(async (tx) => {
      await tx
        .insert(ssoProviders)
        .values(pairedProviderRow(providerId, row.name, { ...moved, clientSecret }, provider));
      await tx.delete(oidcSettings);
    });
    return { move: PairingMove.Moved, providerId };
  } catch (error) {
    const isFinal = error instanceof PairingError && FINAL_FAILURES.includes(error.reason);
    if (isFinal) {
      await db.delete(oidcSettings);
      return { move: PairingMove.Dropped, reason: error.message };
    }
    if (error instanceof PairingError) {
      return { move: PairingMove.Deferred, reason: error.message };
    }
    throw error;
  }
}
