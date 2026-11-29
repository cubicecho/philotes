import { boolean, index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { users } from './users.ts';

/**
 * The OIDC providers people sign in with: `@better-auth/sso`'s `ssoProvider` model, with the columns
 * `@cubicecho/better-auth-oidc-pairing` adds (name, source, and the RFC 7592 registration credentials).
 * `server/src/auth/better-auth.ts` maps the model onto this table by key, so the property names are the ones
 * better-auth reads. Rows are written only by the pairing plugin and the boot migration (sso/migrate.ts), with
 * no owner. `oidc_config` holds the client secret and `registration_access_token` a credential, which is why
 * the table is not in the GraphQL schema.
 */
export const ssoProviders = pgTable(
  'sso_providers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    issuer: text('issuer').notNull(),
    // JSON in the shape @better-auth/sso reads, client secret included.
    oidcConfig: text('oidc_config'),
    samlConfig: text('saml_config'),
    // Always null here: pairing is the instance's, not a user's.
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    providerId: text('provider_id').notNull(),
    organizationId: text('organization_id'),
    domain: text('domain').notNull(),
    domainVerified: boolean('domain_verified'),
    // What the login page's button calls the provider.
    name: text('name'),
    // `env` or `paired`: which the pairing plugin keeps. A row without one is not the plugin's.
    source: text('source'),
    registrationAccessToken: text('registration_access_token'),
    registrationClientUri: text('registration_client_uri'),
  },
  (table) => [
    uniqueIndex('uq_sso_providers_provider_id').on(table.providerId),
    index('idx_sso_providers_user_id').on(table.userId),
  ],
);

/** A provider row as read. */
export type SsoProvider = typeof ssoProviders.$inferSelect;
