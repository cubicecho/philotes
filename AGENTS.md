# AGENTS.md — Philotes Personal CRM

## Project Overview

Philotes is an open-source personal CRM built with TypeScript. It uses a monorepo
structure (npm workspaces) with three packages: `app/` (frontend), `server/`
(GraphQL API), and `db/` (database schema and connection).

## Tech Stack

| Layer    | Technology                                        |
| -------- | ------------------------------------------------- |
| Frontend | React 19, Expo Router (web target), Apollo Client |
| UI       | React Native primitives, Tailwind 4 via NativeWind 5, [cubeui](https://github.com/cubicecho/cubeui) (native registry) |
| API      | GraphQL Yoga on Express 5, better-auth, zod       |
| Database | Drizzle ORM on PostgreSQL (PGlite in tests)        |
| Testing  | Vitest                                             |
| Linting  | Biome (formatter + linter)                         |
| Runtime  | Node.js 26+, ESM (`"type": "module"` throughout)  |

## Project Structure

```
philotes/
├── app/                     # Frontend (Expo Router, web target)
│   ├── app/                 # File-based routes — the router reads THIS directory
│   │   ├── _layout.tsx      # Root layout (theme, ApolloProvider, Stack)
│   │   ├── login.tsx        # Unauthenticated routes live at the top level
│   │   └── (app)/           # Authenticated group (redirects to /login)
│   ├── src/
│   │   ├── __generated__/   # Generated GraphQL types (do not edit)
│   │   ├── components/
│   │   │   ├── ui/          # cubeui primitives, vendored (Button, Dialog, Input, …)
│   │   │   ├── *.tsx        # cubeui layout shells, vendored (PageLayout, Section, Sidebar, …)
│   │   │   ├── domain/      # Feature components (person/, label/, task/, …)
│   │   │   ├── layouts/     # The app shell (sidebar rail + phone bar)
│   │   │   └── settings/    # API keys, imports and exports
│   │   ├── hooks/           # useQueryStringState, useAvatarUpload, usePeople
│   │   └── lib/             # auth, apollo, api-url, device-store, connection, cache-store, people-sync, defaults.ts, vocabulary.ts, time.ts, useAllRows, exports
│   ├── app.json             # Expo config
│   ├── eas.json             # EAS build profiles (Android development build)
│   ├── assets/              # App icon, adaptive icon, splash, favicon
│   ├── components.json      # shadcn CLI config — points at the cubeui native registry
│   ├── global.css           # Imports cubeui-tokens.css (generated — do not edit)
│   └── metro.config.js      # Metro bundler config
├── server/                  # GraphQL API (GraphQL Yoga on Express 5)
│   ├── __generated__/       # Generated SDL + resolver types (do not edit)
│   └── src/
│       ├── index.ts         # Server entry point (port 3000)
│       ├── core/            # config (env), defaults (tunables), wire, context, errors, validation
│       ├── graphql/         # build-schema, tenancy, write-guards, operation-limits, handler
│       ├── http/            # createApp, health, static files, shutdown, sso (the OIDC redirects)
│       ├── auth/            # better-auth (with the OIDC pairing plugin), admin and the setup window, sign-in resolvers, rate limit, email
│       ├── sso/             # The app's GraphQL over the OIDC pairing plugin (resolvers), and the boot move from oidc_settings (migrate)
│       ├── <domain>/        # persons, notes, tasks, …: input.ts, hooks.ts, resolvers.ts
│       └── __tests__/       # Server tests
├── db/                      # Database layer (Drizzle ORM on Postgres)
│   ├── drizzle/             # Generated migrations
│   └── src/
│       ├── models/          # One file per table — the actual definitions
│       ├── schema.ts        # Barrel re-exporting models/
│       ├── relations.ts     # defineRelations config (drives the GraphQL schema)
│       ├── defaults.ts      # Every tunable: connection timings, seed counts
│       ├── wait.ts          # waitForDatabase: retries the first connection at boot
│       └── index.ts         # DB singleton + re-exports
├── docs/                    # Technical documentation for AI agents
├── vitest.config.ts         # Root config — runs every workspace's tests
├── biome.json               # Biome config (linter + formatter)
└── package.json             # Root workspace config
```

## Documentation Reference

Consult these docs before making changes to the corresponding area:

| Topic | Document |
| ----- | -------- |
| Database tables, migrations, Drizzle patterns | [`docs/database.md`](docs/database.md) |
| Server layout, schema generation, validation, custom resolvers | [`docs/server.md`](docs/server.md) |
| GraphQL queries, mutations, types, filtering | [`docs/graphql.md`](docs/graphql.md) |
| CardDAV address book: paths, sign-in, sync tokens, known gaps | [`docs/carddav.md`](docs/carddav.md) |
| React app, routing, Apollo Client, form pattern | [`docs/frontend.md`](docs/frontend.md) |
| UI primitives, domain components, layout pattern | [`docs/components.md`](docs/components.md) |
| Android: EAS development build, config, keeping Expo packages in step | [`docs/android.md`](docs/android.md) |
| Mutation-with-callback pattern for detail-view sub-components | [`docs/patterns.md`](docs/patterns.md) |
| Researched but not-yet-built features | [`docs/backlog.md`](docs/backlog.md) |
| Background research behind the product decisions | [`docs/research/`](docs/research/) |

## Build / Dev / Lint / Test Commands

All commands run from the **project root**.

### Development
```bash
npm run dev              # Start both server and app concurrently
npm run dev:app          # Start only the Expo dev server (port 8081)
npm run dev:server       # Start only the API server (port 3000, with watch)
```

### Building
```bash
npm run build            # Codegen, then the web export
npm run build:app        # Build only the frontend
npm run build:android    # Export the Android JavaScript bundle (what CI checks)
npm run android          # Metro for an installed development build
npm run android:build    # Queue an EAS development build (uses the account's quota)
```

### GraphQL Codegen
```bash
npm run codegen          # Generate types for both app and server
npm run codegen:app      # Generate client-side types (app/src/__generated__/)
npm run codegen:server   # Generate server resolver types (server/__generated__/)
```

> **Important:** Run `npm run codegen` after any change to the Drizzle schema
> or the `buildSchema` config (both change the GraphQL schema), or to GraphQL
> documents in `app/src/` and `app/app/` (queries, mutations, fragments). The
> generated files in `app/src/__generated__/` and `server/__generated__/` must
> be up to date before running type checks, tests, or builds.

### Testing
```bash
npm test                 # Run all tests once
npm run test:watch       # Run tests in watch mode

# Run a single test file:
npx vitest run server/src/__tests__/tenancy.test.ts

# Run tests matching a name pattern:
npx vitest run -t "covers every table in the schema"
```

### Linting & Formatting (Biome)
```bash
npm run check            # Run codegen, then check:biome and check:types
npm run check:biome      # Biome format, lint and import order, with fixes applied
npx biome ci .           # The same checks without writing (what CI should run)
npm run check:types      # Run tsc --noEmit across all packages (app, server, db)
```

### Database
```bash
npm run db:generate      # Generate Drizzle migration files
npm run db:migrate       # Run pending migrations
npm run db:push          # Push schema directly to DB (dev only)
npm run db:studio        # Open Drizzle Studio
```

### Git

Use merge instead of rebase when integrating remote changes:

```bash
git pull --no-rebase
```

Do not add `Co-Authored-By` trailers to commit messages.

### Worktrees

When working in a git worktree, run the following command to install dependencies
faster by preferring the local npm cache:

```bash
npm ci --prefer-offline --no-audit
```

## Code Style Guidelines

### Formatting (Biome)
Do not hand-format — run `npm run check:biome`. The settings, from `biome.json`:

- **Semicolons**: always
- **Quotes**: single quotes (`'`)
- **Indentation**: 2 spaces
- **Trailing commas**: all (including function params)
- **Line width**: 120 characters
- **Arrow parens**: always (`(x) => x`, not `x => x`)
- **Line endings**: LF
- **Import order**: sorted by Biome's `organizeImports` assist

### Imports
- Use **`type` imports** for type-only imports — enforced by Biome rule
  `style/useImportType`:
  ```ts
  import type { Person } from '@cubicecho/philotes-db';   // correct
  import { type Person } from '@cubicecho/philotes-db';   // also acceptable
  import { Person } from '@cubicecho/philotes-db';        // ERROR if Person is only used as a type
  ```
- Use `@/` path alias for imports within `app/` (maps to `app/src/`):
  ```ts
  import { Button } from '@/components/ui/button';
  import { cn } from '@/lib/utils';
  ```
- Use `@cubicecho/philotes-db` package name when importing from `db/` in `server/`
- Use **`.ts` extensions** in relative `server/` and `db/` imports. Node runs
  those packages directly, stripping the types itself, so the import
  specifier names the file that exists:
  ```ts
  import { schema } from './schema.ts';        // server/ and db/
  ```
  `app/` is bundled by Metro and omits the extension entirely:
  ```ts
  import { Button } from '@/components/ui/button';
  ```

### TypeScript
- **Strict mode** enabled everywhere — no implicit `any`, strict null checks
- Prefix unused parameters with `_` (enforced by Biome):
  ```ts
  const handler = (_req: Request, res: Response) => { ... }
  ```
- Use `interface` for object shapes, `type` for unions/intersections/utilities
- Export types alongside runtime values from shared packages (`db/`)
- Use `unknown` over `any` — `suspicious/noExplicitAny` is an error; an
  unavoidable one carries `// biome-ignore lint/suspicious/noExplicitAny: <reason>`
- Every package extends `tsconfig.base.json`. It sets `erasableSyntaxOnly`
  (no `enum`, `namespace` or parameter properties — Node has to be able to strip
  the types), `verbatimModuleSyntax`, `noUnusedLocals` and `noUnusedParameters`
- No non-null assertions (`value!`) — narrow the value instead
- Every `if`, `else` and loop body is a braced block on its own lines
- A logic check is negated by comparing with `false`, in a positively named
  const (`const isMissing = ids.has(id) === false;`), not with `!`. A null guard
  (`if (!value)`) may keep the `!`. `no-negation.grit` enforces it

### Values
- **No magic values.** A number or string that could be tuned lives in the
  package's `defaults.ts` (`db/src/defaults.ts`, `server/src/core/defaults.ts`,
  `app/src/lib/defaults.ts`) as a member of a frozen `<CONCEPT>_DEFAULTS`
  object whose interface documents each member, with the unit in the name
  (`debounceMs`, `upcomingWindowDays`). Those files hold values only and import
  nothing. Unit conversions and protocol words live in `server/src/core/wire.ts`
  and `app/src/lib/time.ts`
- **A closed set of values is a named vocabulary**, never bare strings:
  `export const Recurrence = { Yearly: 'yearly', … } as const;` with a type of
  the same name. The db package's models own them (`ContactType`,
  `AddressType`, `Recurrence`, `MilestoneType`, `InteractionChannel`,
  `InteractionSentiment`, `ContactFrequency`); the server imports them from
  `@cubicecho/philotes-db/schema`, and the app uses the generated GraphQL enums
  or `app/src/lib/vocabulary.ts`, which a test holds in step with the db's
- A value-to-value mapping is a named `Record` keyed by the vocabulary, not a
  `switch`

### Naming Conventions
- **Files**: `kebab-case.ts` / `kebab-case.tsx`
- **Components**: `PascalCase` (function name and export)
- **Variables/functions**: `camelCase`
- **Types/Interfaces**: `PascalCase`
- **Constants**: `SCREAMING_SNAKE_CASE` for true constants, `camelCase` for
  config objects
- **Database columns**: `snake_case` in SQL, `camelCase` in Drizzle schema
  (Drizzle maps between them)
- **GraphQL**: `camelCase` for fields, `PascalCase` for types, `PascalCase`
  with `Input` suffix for input types

### React / Frontend
- Use **function components** exclusively (no class components)
- UI comes from **cubeui**, vendored with the shadcn CLI from its *native*
  registry: primitives in `app/src/components/ui/`, layout shells directly in
  `app/src/components/`. Do not hand-edit them — fix it upstream in
  `cubicecho/cubeui` and re-run `npx shadcn@latest add @cubeui/<item> --overwrite`
  from `app/`
- Custom app components go in `app/src/components/domain/`, `components/layouts/`
  or `components/settings/`
- Routes are file-based via **Expo Router** in `app/app/` — note that this is
  `app/app/`, not `app/src/`, which holds everything that is not a route.
  A directory in parentheses is a layout group: `(app)/` is the authenticated
  area, whose `_layout.tsx` redirects to `/login` when there is no token
- The root layout is `app/app/_layout.tsx`; the ApolloClient is built in
  `app/src/lib/apollo.ts`
- **Write React Native primitives, not DOM elements.** `View`, `Text`,
  `Pressable`, `ScrollView` and `Image` with Tailwind classes; `onPress`, not
  `onClick`. The web is the only target shipped today, through
  react-native-web, but nothing is written against the DOM. The rules that
  follow from that are in [`docs/frontend.md`](docs/frontend.md#react-native-rules)
- Icons come from `@/components/ui/icons` (cubeui's set) or
  `@/components/app-icons` (the app's extras) — never from `lucide-react` directly
- Use Apollo Client hooks (`useQuery`, `useMutation`) for data fetching
- Always pass `refetchQueries` on mutations that modify lists
- See [`docs/frontend.md`](docs/frontend.md) and [`docs/components.md`](docs/components.md)

### GraphQL / Server
- The GraphQL schema is **generated** from the Drizzle schema by
  `@vantreeseba/drizzle-graphql` — there are no hand-written CRUD resolvers
- `server/src/graphql/build-schema.ts` calls `buildSchema(db, ...)` and applies the extensions
- Multi-tenancy is **configuration, not resolver code**: `server/src/graphql/tenancy.ts`
  declares the row scope and the server-owned `userId`. Prefer adding to that
  config over overriding a generated resolver, which loses the scope, filter
  compilation and batching that come with it
- A new table needs a `scope` entry or it is visible across tenants —
  `server/src/__tests__/graphql/tenancy.test.ts` fails until it has one
- Server code is grouped by subject: a domain folder holds `input.ts` (zod
  schemas), `hooks.ts` (`onWrite` validation and ownership checks) and
  `resolvers.ts` (extensions). A new table needs an entry in `WRITE_HOOKS` or
  its generated writes go unchecked
- Every list is paged and every operation has a cost ceiling
  (`OPERATION_LIMIT_DEFAULTS`). A client that needs every row pages with
  `useAllRows`
- To add custom mutations/queries, extend the generated schema (see
  [`docs/server.md`](docs/server.md) for the extension pattern)
- **OIDC sign-in** is `@better-auth/sso` with `@cubicecho/better-auth-oidc-pairing`
  (`oidcPairingPlugins` in `auth/better-auth.ts`). Providers are `sso_providers`
  rows: the environment's (`OIDC_ISSUER`, `OIDC_CLIENT_ID` and a required
  `OIDC_CLIENT_SECRET`, passed as `pinned` under the id `oidc`, listed as `ENV`
  and never unpaired from the app) beside up to `AUTH_DEFAULTS.oidcMaxProviders`
  paired from setup URLs (`sso/resolvers.ts`). Rules that are easy to break:
  - **The instance is built once, at boot, and never rebuilt.** A pairing is a
    row the plugin reads per sign-in. `index.ts` calls
    `auth.api.listOidcProviders` once so a bad table fails the boot.
  - **Only `index.ts` passes `pinned`** (the provider, or `null` when unset,
    which deletes a row written before). Any other instance leaves it out, and
    in tests every instance on one database passes the same.
  - **Who may pair is `mayChangeSignIn` (`auth/admin.ts`)**: the admin at any
    time; while nobody has signed up, anyone, but only within
    `AUTH_DEFAULTS.ssoSetupWindowMinutes` of the `startedAt` `index.ts`
    captures before it waits for Postgres. The first account is the admin.
  - **The redirect URI is `<SERVER_URL>/api/auth/sso/callback/<id>`**
    (`oidcRedirectUri()` for the environment's, printed at boot). Sign-in
    starts at `/api/auth/oidc-pairing/sign-in/<id>` and ends on `/auth/sso`
    with a one-time token, which `verifyOneTimeToken` swaps for a bearer
    session. `authConfig.ssoProviders[].signInPath` is on the server's origin,
    so the app puts `apiUrl()` in front.
  - **`sso_providers` and `oidc_settings` hold client secrets**: both are in
    `SERVER_TABLES`, out of the GraphQL schema. `oidc_settings` is read only by
    the boot move (`sso/migrate.ts`) and is dropped in a later release.
  - **Names** come from the plugin (`name`, `preferred_username`, the local
    part). A `user.create.before` hook that fills in a blank name must leave
    `/sso/` paths alone, or the provider's username is lost
- Server runs on port **3000**; the web app reaches it via `EXPO_PUBLIC_API_URL`,
  a device via the address typed at sign-in. Both go through `@/lib/api-url`
- See [`docs/server.md`](docs/server.md) and [`docs/graphql.md`](docs/graphql.md)

### Database / Drizzle
- See [`docs/database.md`](docs/database.md) for the table inventory, column
  conventions, tenancy rules, migration workflow, and table patterns. The
  model files themselves are the schema reference — do not trust a copy
- Table definitions live in `db/src/models/`, one file per table.
  `db/src/schema.ts` is only a barrel that re-exports them
- Relations defined in `db/src/relations.ts` using `defineRelations`. This
  config — not the table list — is what drizzle-graphql reads, so a table with
  no relations entry gets no relation fields in the API
- Nearly every table carries a `user_id`. A new one almost certainly needs it,
  plus a `scope` entry in `server/src/graphql/tenancy.ts` (see above)
- `db/src/index.ts` is a **singleton**: one postgres-js client, created at
  import time, which throws when `DATABASE_URL` is empty. Only
  `server/src/index.ts` and `server/src/graphql/schema.ts` import it. Everything
  else takes `db` as an argument and imports tables from
  `@cubicecho/philotes-db/schema`
- `@cubicecho/philotes-db` exports its TypeScript sources, which Node runs directly, so
  there is no build step between editing `db/src` and using it
- Development needs a Postgres: `npm run db:up` starts one in Docker on port
  5439, and the server applies the migrations at boot

### Error Handling
- Server resolvers throw or let errors propagate; Yoga masks anything that is
  not a `GraphQLError`. Use the helpers in `server/src/core/errors.ts`
  (`badInput`, `notFound`, `requireAuth`) when a client needs to branch on the code
- Never let an error message reveal a row the caller is not allowed to see —
  report "not found" rather than "forbidden". The one `FORBIDDEN` about
  sign-in is `pairSso`/`unpairSso`: they are about the instance, not a row
- Frontend: use Apollo Client error states from `useQuery`/`useMutation`. The
  root layout clears the token and redirects on an `UNAUTHENTICATED` code
- Never swallow errors silently — always surface them to the user or log them

### Testing
- Test files go in `__tests__/` directories adjacent to source, or as
  `*.test.ts` / `*.test.tsx` files. One root `vitest.config.ts` picks up every
  workspace, so run tests from the repo root
- Tests use `describe`/`it`/`expect` from Vitest (globals enabled)
- **Do not import the root of `@cubicecho/philotes-db` from a test.** It is the
  real client and throws without `DATABASE_URL`. Import tables from
  `@cubicecho/philotes-db/schema`, and get a database from `createTestDb()` in
  `server/src/__tests__/helpers.ts`: a fresh in-memory PGlite with the current
  tables pushed from the models
- Do not `vi.mock` this repo's own modules. Pass the test database to
  `createClient(db, userId)` or `createApp({ db })` instead
