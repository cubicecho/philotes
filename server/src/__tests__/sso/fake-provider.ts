import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { HttpStatus } from '../../core/wire.ts';

// A stand-in for heautou (oidc-provider) on a loopback port: discovery, Dynamic Client Registration on an
// initial access token (RFC 7591), reading, updating and deleting the client on its registration access token
// (RFC 7592), and a code flow with a client secret in a Basic header, PKCE and a signed id token.

export const SETUP_TOKEN = 'iat-good';
export const CLIENT_ID = 'philotes';
export const CLIENT_SECRET = 'philotes-secret';
export const REGISTRATION_TOKEN = 'rat-1';

/** Who the provider signs in. */
export interface Profile {
  sub: string;
  email?: string;
  name?: string;
  preferred_username?: string;
}

export interface FakeProvider {
  issuer: string;
  /** What discovery says the issuer is. Set it to another to forge the document. */
  claimedIssuer: string;
  /** Whether discovery names a registration endpoint. */
  canRegister: boolean;
  /** What the next registration answers, when the token is good. */
  answer: 'created' | 'badRedirect' | 'rateLimited';
  /** Each registration's body and `authorization` header. */
  registrations: { body: Record<string, unknown>; authorization: string | undefined }[];
  /** The client's redirect URIs, as registration, RFC 7592 and the authorize step see them. */
  redirectUris: string[];
  /** Each delete's `authorization` header. */
  deletions: (string | undefined)[];
  /** What deleting and updating the client answer. */
  deleteStatus: number;
  updateStatus: number;
  /** Who the next sign-in is. */
  profile: Profile;
  /** Plays the browser at the authorize endpoint: the code and state it would be sent back with. */
  authorize(url: string): { code: string; state: string; redirectUri: string };
  /** The setup URL that pairs with it. */
  setupUrl(token?: string, name?: string): string;
  close(): Promise<void>;
}

/**
 * Starts the provider.
 *
 * @returns It, listening on 127.0.0.1, under the path `/oidc`.
 */
export async function startFakeProvider(): Promise<FakeProvider> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, { challenge: string; redirectUri: string; profile: Profile }>();
  const app = express();
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/oidc`;

  const fake: FakeProvider = {
    issuer,
    claimedIssuer: issuer,
    canRegister: true,
    answer: 'created',
    registrations: [],
    redirectUris: [],
    deletions: [],
    deleteStatus: HttpStatus.NoContent,
    updateStatus: HttpStatus.Ok,
    profile: { sub: 'u1', email: 'ada@example.com', name: 'Ada' },
    authorize(url) {
      const params = new URL(url).searchParams;
      const redirectUri = params.get('redirect_uri') ?? '';
      const isRegistered = params.get('client_id') === CLIENT_ID && fake.redirectUris.includes(redirectUri);
      if (isRegistered === false) {
        throw new Error(`unregistered client or redirect URI: ${redirectUri}`);
      }
      const code = randomUUID();
      codes.set(code, { challenge: params.get('code_challenge') ?? '', redirectUri, profile: fake.profile });
      return { code, state: params.get('state') ?? '', redirectUri };
    },
    setupUrl: (token = SETUP_TOKEN, name = 'heautou') =>
      `${issuer}#setup=${encodeURIComponent(token)}&name=${encodeURIComponent(name)}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };

  const metadata = () => ({
    client_id: CLIENT_ID,
    client_name: 'Philotes',
    redirect_uris: fake.redirectUris,
    token_endpoint_auth_method: 'client_secret_basic',
    grant_types: ['authorization_code'],
    response_types: ['code'],
    registration_access_token: REGISTRATION_TOKEN,
    registration_client_uri: `${issuer}/reg/${CLIENT_ID}`,
  });

  app.get('/oidc/.well-known/openid-configuration', (_req, res) => {
    res.json({
      issuer: fake.claimedIssuer,
      authorization_endpoint: `${issuer}/auth`,
      token_endpoint: `${issuer}/token`,
      userinfo_endpoint: `${issuer}/me`,
      jwks_uri: `${issuer}/jwks`,
      ...(fake.canRegister ? { registration_endpoint: `${issuer}/reg` } : {}),
      id_token_signing_alg_values_supported: ['RS256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic'],
    });
  });
  app.post('/oidc/reg', express.json(), (req, res) => {
    fake.registrations.push({ body: req.body, authorization: req.headers.authorization });
    if (req.headers.authorization !== `Bearer ${SETUP_TOKEN}`) {
      res.status(HttpStatus.Unauthorized).json({ error: 'invalid_token', error_description: 'invalid token provided' });
      return;
    }
    if (fake.answer === 'rateLimited') {
      res.status(HttpStatus.TooManyRequests).json({ error: 'too_many_requests' });
      return;
    }
    if (fake.answer === 'badRedirect') {
      res
        .status(HttpStatus.BadRequest)
        .json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must use https' });
      return;
    }
    fake.redirectUris = req.body.redirect_uris;
    res.status(HttpStatus.Created).json({ ...metadata(), client_secret: CLIENT_SECRET });
  });
  const isManager = (authorization: string | undefined) => authorization === `Bearer ${REGISTRATION_TOKEN}`;
  app.get(`/oidc/reg/${CLIENT_ID}`, (req, res) => {
    if (isManager(req.headers.authorization) === false) {
      res.status(HttpStatus.Unauthorized).json({ error: 'invalid_token' });
      return;
    }
    res.json(metadata());
  });
  app.put(`/oidc/reg/${CLIENT_ID}`, express.json(), (req, res) => {
    if (isManager(req.headers.authorization) === false || fake.updateStatus !== HttpStatus.Ok) {
      res
        .status(isManager(req.headers.authorization) ? fake.updateStatus : HttpStatus.Unauthorized)
        .json({ error: 'invalid_client_metadata' });
      return;
    }
    fake.redirectUris = req.body.redirect_uris;
    res.json(metadata());
  });
  app.delete(`/oidc/reg/${CLIENT_ID}`, (req, res) => {
    fake.deletions.push(req.headers.authorization);
    res.status(fake.deleteStatus).end();
  });
  app.get('/oidc/jwks', (_req, res) => {
    res.json({ keys: [jwk] });
  });
  app.post('/oidc/token', express.urlencoded({ extended: false }), async (req, res) => {
    const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
    if (req.headers.authorization !== `Basic ${basic}`) {
      res.status(HttpStatus.Unauthorized).json({ error: 'invalid_client' });
      return;
    }
    const grant = codes.get(req.body.code);
    codes.delete(req.body.code);
    const challenge = createHash('sha256').update(String(req.body.code_verifier)).digest('base64url');
    if (!grant || grant.challenge !== challenge || grant.redirectUri !== req.body.redirect_uri) {
      res.status(HttpStatus.BadRequest).json({ error: 'invalid_grant' });
      return;
    }
    const { profile } = grant;
    const idToken = await new SignJWT({ ...profile, email_verified: profile.email ? true : undefined })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience(CLIENT_ID)
      .setSubject(profile.sub)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    res.json({ access_token: `at-${profile.sub}`, token_type: 'Bearer', expires_in: 300, id_token: idToken });
  });
  app.get('/oidc/me', (req, res) => {
    const sub = String(req.headers.authorization).replace('Bearer at-', '');
    const profile = sub === fake.profile.sub ? fake.profile : null;
    res.json(profile ? { ...profile, email_verified: Boolean(profile.email) } : {});
  });
  return fake;
}
