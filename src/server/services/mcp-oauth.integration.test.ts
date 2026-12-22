import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { createHash, randomUUID } from 'crypto';
import type { AddressInfo } from 'net';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { setupTestDb, teardownTestDb, testPrisma, clearTestDb } from '@/test/setup-test-db';
import type { SessionSettingsSource } from './settings-merger';

vi.mock('@/lib/logger', async () => (await import('@/test/mock-logger')).mockLoggerModule());

let oauth: typeof import('./mcp-oauth');
let scope: typeof import('./settings-scope');
let crypto: typeof import('@/lib/crypto');

const NO_REPO_SESSION: SessionSettingsSource = {
  repoFullName: null,
  claudeModel: null,
  effortLevel: null,
  sessionToolsEnabled: false,
};
const APP_ORIGIN = 'https://app.example.ts.net';
const REDIRECT_URI = `${APP_ORIGIN}/api/mcp/oauth/callback`;

/**
 * A remote MCP server that guards `/api/mcp` and hosts its own authorization
 * server, wired the way a spec-compliant one is: 401 + `WWW-Authenticate` with a
 * path-inserted `resource_metadata`, RFC 9728 + RFC 8414 documents, DCR, and a
 * PKCE-checking token endpoint. Running it for real is the only way to cover the
 * discovery chain, which is where remote servers actually differ.
 */
class FakeMcpAuthServer {
  server: Server;
  baseUrl = '';
  /** Authorization codes minted at /authorize, by code. */
  codes = new Map<string, { challenge: string; redirectUri: string }>();
  registrations: Array<Record<string, unknown>> = [];
  tokenRequests: Array<Record<string, string>> = [];
  issuedRefreshToken = 'refresh-1';
  accessTokenLifetimeSeconds: number | undefined = 3600;
  /** When set, the token endpoint rejects every request with this OAuth error. */
  tokenError: string | null = null;
  registrationEndpointEnabled = true;
  /** Replaces the 401's `resource_metadata` pointer, to test the well-known fallback. */
  advertisedResourceMetadata: string | null = null;
  tokenEndpointAuthMethods = ['none', 'client_secret_post'];
  /** Serve AS metadata only at the OIDC location, with the RFC 8414 one erroring. */
  oidcOnly = false;
  /** Replaces the advertised authorization_endpoint, to test metadata validation. */
  hostileAuthorizationEndpoint: string | null = null;

  constructor() {
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve, reject) =>
      this.server.close((err) => (err ? reject(err) : resolve()))
    );
  }

  get mcpUrl(): string {
    return `${this.baseUrl}/api/mcp`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.baseUrl);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === '/api/mcp') {
      const authorization = req.headers.authorization;
      if (!authorization) {
        res.writeHead(401, {
          'www-authenticate': `Bearer realm="OAuth", resource_metadata="${
            this.advertisedResourceMetadata ??
            `${this.baseUrl}/.well-known/oauth-protected-resource/api/mcp`
          }"`,
        });
        res.end();
        return;
      }
      json(200, { ok: true });
      return;
    }

    if (url.pathname === '/.well-known/oauth-protected-resource/api/mcp') {
      json(200, {
        resource: this.mcpUrl,
        authorization_servers: [`${this.baseUrl}/tenant`],
        scopes_supported: ['data:read'],
      });
      return;
    }

    const asMetadataPath = this.oidcOnly
      ? '/.well-known/openid-configuration/tenant'
      : '/.well-known/oauth-authorization-server/tenant';
    if (this.oidcOnly && url.pathname === '/.well-known/oauth-authorization-server/tenant') {
      res.writeHead(500).end();
      return;
    }
    if (url.pathname === asMetadataPath) {
      json(200, {
        issuer: `${this.baseUrl}/tenant`,
        authorization_endpoint:
          this.hostileAuthorizationEndpoint ?? `${this.baseUrl}/tenant/authorize`,
        token_endpoint: `${this.baseUrl}/tenant/token`,
        ...(this.registrationEndpointEnabled
          ? { registration_endpoint: `${this.baseUrl}/tenant/register` }
          : {}),
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: this.tokenEndpointAuthMethods,
      });
      return;
    }

    if (url.pathname === '/tenant/register') {
      const registration = JSON.parse(await readBody(req)) as Record<string, unknown>;
      this.registrations.push(registration);
      json(201, { ...registration, client_id: 'registered-client', client_id_issued_at: 1 });
      return;
    }

    if (url.pathname === '/tenant/token') {
      const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
      this.tokenRequests.push(params);
      if (this.tokenError) {
        json(400, { error: this.tokenError, error_description: 'nope' });
        return;
      }
      if (params.grant_type === 'authorization_code') {
        const minted = this.codes.get(params.code);
        if (!minted || minted.challenge !== codeChallengeFor(params.code_verifier)) {
          json(400, { error: 'invalid_grant', error_description: 'PKCE mismatch' });
          return;
        }
        this.codes.delete(params.code);
      }
      json(200, {
        access_token: `access-${this.tokenRequests.length}`,
        token_type: 'Bearer',
        ...(this.issuedRefreshToken ? { refresh_token: this.issuedRefreshToken } : {}),
        expires_in: this.accessTokenLifetimeSeconds,
        scope: 'data:read',
      });
      return;
    }

    res.writeHead(404).end();
  }

  /** Stand in for the user's browser approving the request at /authorize. */
  approve(authorizeUrl: string): { state: string; code: string } {
    const url = new URL(authorizeUrl);
    const code = `code-${this.codes.size + 1}`;
    this.codes.set(code, {
      challenge: url.searchParams.get('code_challenge')!,
      redirectUri: url.searchParams.get('redirect_uri')!,
    });
    return { state: url.searchParams.get('state')!, code };
  }
}

function readBody(req: {
  on: (event: string, cb: (chunk?: Buffer) => void) => void;
}): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk!));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function codeChallengeFor(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

let remote: FakeMcpAuthServer;

async function addOAuthServer(name = 'remote'): Promise<void> {
  await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
    name,
    type: 'http',
    url: remote.mcpUrl,
    authType: 'oauth',
  });
}

async function connect(name = 'remote'): Promise<void> {
  const { authorizeUrl } = await scope.startScopeMcpOAuth(scope.GLOBAL_SCOPE, name, APP_ORIGIN);
  const { state, code } = remote.approve(authorizeUrl);
  await oauth.completeMcpOAuthFlow({ state, code });
}

function credential(name = 'remote') {
  return testPrisma.mcpOAuth.findFirstOrThrow({ where: { mcpServer: { name } } });
}

describe('MCP OAuth', () => {
  beforeAll(async () => {
    await setupTestDb();
    oauth = await import('./mcp-oauth');
    scope = await import('./settings-scope');
    crypto = await import('@/lib/crypto');
    remote = new FakeMcpAuthServer();
    await remote.start();
  });

  afterAll(async () => {
    await remote.stop();
    await teardownTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    remote.codes.clear();
    remote.registrations = [];
    remote.tokenRequests = [];
    remote.tokenError = null;
    remote.registrationEndpointEnabled = true;
    remote.hostileAuthorizationEndpoint = null;
    remote.advertisedResourceMetadata = null;
    remote.tokenEndpointAuthMethods = ['none', 'client_secret_post'];
    remote.oidcOnly = false;
    remote.issuedRefreshToken = 'refresh-1';
    remote.accessTokenLifetimeSeconds = 3600;
  });

  it('discovers, registers and authorizes, storing only ciphertext', async () => {
    await addOAuthServer();
    const { authorizeUrl } = await scope.startScopeMcpOAuth(
      scope.GLOBAL_SCOPE,
      'remote',
      APP_ORIGIN
    );

    expect(remote.registrations).toHaveLength(1);
    expect(remote.registrations[0]).toMatchObject({
      redirect_uris: [REDIRECT_URI],
      // The AS advertises "none", so a public PKCE client is what we ask for.
      token_endpoint_auth_method: 'none',
      scope: 'data:read',
    });

    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe(`${remote.baseUrl}/tenant/authorize`);
    expect(url.searchParams.get('client_id')).toBe('registered-client');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    // RFC 8707: the token must be minted for the MCP endpoint, not the origin.
    expect(url.searchParams.get('resource')).toBe(remote.mcpUrl);
    expect(url.searchParams.get('scope')).toBe('data:read');

    const pending = await credential();
    expect(pending.flowState).toBe(url.searchParams.get('state'));
    expect(crypto.decrypt(pending.codeVerifier!)).toHaveLength(43);
    expect(codeChallengeFor(crypto.decrypt(pending.codeVerifier!))).toBe(
      url.searchParams.get('code_challenge')
    );

    const { state, code } = remote.approve(authorizeUrl);
    expect(await oauth.completeMcpOAuthFlow({ state, code })).toEqual({ serverName: 'remote' });

    const connected = await credential();
    expect(connected.accessToken).not.toContain('access-');
    expect(crypto.decrypt(connected.accessToken!)).toBe('access-1');
    expect(crypto.decrypt(connected.refreshToken!)).toBe('refresh-1');
    expect(connected.authorizedAt).not.toBeNull();
    expect(connected.lastError).toBeNull();
    // The flow is consumed, so a replayed callback has nothing to match.
    expect(connected.flowState).toBeNull();
    expect(connected.codeVerifier).toBeNull();
  });

  it('falls back to the path-inserted well-known location when the advertised pointer is broken', async () => {
    remote.advertisedResourceMetadata = `${remote.baseUrl}/missing`;
    await addOAuthServer();
    const { authorizeUrl } = await scope.startScopeMcpOAuth(
      scope.GLOBAL_SCOPE,
      'remote',
      APP_ORIGIN
    );
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe(`${remote.baseUrl}/tenant/authorize`);
    expect(url.searchParams.get('resource')).toBe(remote.mcpUrl);
  });

  it('moves on to the OIDC location when the RFC 8414 one errors', async () => {
    remote.oidcOnly = true;
    await addOAuthServer();
    const { authorizeUrl } = await scope.startScopeMcpOAuth(
      scope.GLOBAL_SCOPE,
      'remote',
      APP_ORIGIN
    );
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe(`${remote.baseUrl}/tenant/authorize`);
  });

  it('registers a confidential client when the server does not advertise "none"', async () => {
    remote.tokenEndpointAuthMethods = ['client_secret_post'];
    await addOAuthServer();
    await scope.startScopeMcpOAuth(scope.GLOBAL_SCOPE, 'remote', APP_ORIGIN);
    expect(remote.registrations[0]).not.toHaveProperty('token_endpoint_auth_method');
  });

  it('injects the access token as an Authorization header for a session', async () => {
    await addOAuthServer();
    await connect();

    const merger = await import('./settings-merger');
    const settings = await merger.loadMergedSessionSettings(randomUUID(), NO_REPO_SESSION);
    expect(settings.mcpServers).toEqual([
      {
        name: 'remote',
        type: 'http',
        url: remote.mcpUrl,
        headers: { Authorization: 'Bearer access-1' },
      },
    ]);
  });

  it('refreshes an expired access token and follows refresh-token rotation', async () => {
    await addOAuthServer();
    await connect();
    await testPrisma.mcpOAuth.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    remote.issuedRefreshToken = 'refresh-2';

    const row = await credential();
    expect(await oauth.ensureMcpAccessToken(row.id)).toBe('access-2');
    expect(remote.tokenRequests.at(-1)).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      resource: remote.mcpUrl,
      scope: 'data:read',
    });

    const refreshed = await credential();
    expect(crypto.decrypt(refreshed.refreshToken!)).toBe('refresh-2');
    expect(refreshed.expiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('coalesces concurrent refreshes so a single-use refresh token is spent once', async () => {
    await addOAuthServer();
    await connect();
    await testPrisma.mcpOAuth.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    const row = await credential();

    const tokens = await Promise.all([
      oauth.ensureMcpAccessToken(row.id),
      oauth.ensureMcpAccessToken(row.id),
      oauth.ensureMcpAccessToken(row.id),
    ]);
    expect(new Set(tokens).size).toBe(1);
    expect(remote.tokenRequests.filter((r) => r.grant_type === 'refresh_token')).toHaveLength(1);
  });

  it('drops a rejected grant so the UI asks for re-authorization', async () => {
    await addOAuthServer();
    await connect();
    await testPrisma.mcpOAuth.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    remote.tokenError = 'invalid_grant';

    const row = await credential();
    expect(await oauth.ensureMcpAccessToken(row.id)).toBeNull();

    const dead = await credential();
    expect(dead.accessToken).toBeNull();
    expect(dead.refreshToken).toBeNull();
    expect(oauth.formatOAuthStatus(dead).state).toBe('error');

    const { mcpServers } = await scope.listScopeSettings(scope.GLOBAL_SCOPE);
    expect(mcpServers[0].oauth).toMatchObject({ state: 'error' });
  });

  it('keeps the grant when a refresh fails for a transient reason', async () => {
    await addOAuthServer();
    await connect();
    await testPrisma.mcpOAuth.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    remote.tokenError = 'temporarily_unavailable';

    const row = await credential();
    expect(await oauth.ensureMcpAccessToken(row.id)).toBeNull();

    const kept = await credential();
    expect(crypto.decrypt(kept.refreshToken!)).toBe('refresh-1');
    expect(kept.lastError).toContain('temporarily_unavailable');
    expect(oauth.formatOAuthStatus(kept).state).toBe('connected');
  });

  it('reuses a registered client on re-authorization', async () => {
    await addOAuthServer();
    await connect();
    await connect();
    expect(remote.registrations).toHaveLength(1);
  });

  it('uses a manually entered client instead of registering one', async () => {
    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: remote.mcpUrl,
      authType: 'oauth',
      oauth: { clientId: 'hand-made', clientSecret: 'sh', scope: 'data:read' },
    });

    const { authorizeUrl } = await scope.startScopeMcpOAuth(
      scope.GLOBAL_SCOPE,
      'remote',
      APP_ORIGIN
    );
    expect(remote.registrations).toHaveLength(0);
    expect(new URL(authorizeUrl).searchParams.get('client_id')).toBe('hand-made');

    const { state, code } = remote.approve(authorizeUrl);
    await oauth.completeMcpOAuthFlow({ state, code });
    expect(remote.tokenRequests.at(-1)).toMatchObject({
      client_id: 'hand-made',
      client_secret: 'sh',
    });

    const stored = await credential();
    expect(crypto.decrypt(stored.clientSecret!)).toBe('sh');
    // Re-saving the form with a blank secret keeps the stored one.
    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: remote.mcpUrl,
      authType: 'oauth',
      oauth: { clientId: 'hand-made', clientSecret: '', scope: '' },
    });
    expect(crypto.decrypt((await credential()).clientSecret!)).toBe('sh');
  });

  it('points at the manual escape hatch when the server has no registration endpoint', async () => {
    remote.registrationEndpointEnabled = false;
    await addOAuthServer();
    await expect(
      scope.startScopeMcpOAuth(scope.GLOBAL_SCOPE, 'remote', APP_ORIGIN)
    ).rejects.toThrow(/does not support dynamic client registration/);
  });

  it('rejects a callback whose state matches no pending flow', async () => {
    await addOAuthServer();
    await expect(oauth.completeMcpOAuthFlow({ state: 'made-up', code: 'c' })).rejects.toThrow(
      /No pending authorization/
    );
  });

  it('rejects a callback after the flow has expired', async () => {
    await addOAuthServer();
    const { authorizeUrl } = await scope.startScopeMcpOAuth(
      scope.GLOBAL_SCOPE,
      'remote',
      APP_ORIGIN
    );
    const { state, code } = remote.approve(authorizeUrl);
    await testPrisma.mcpOAuth.updateMany({
      data: { flowStartedAt: new Date(Date.now() - 60 * 60 * 1000) },
    });

    await expect(oauth.completeMcpOAuthFlow({ state, code })).rejects.toThrow(/expired/);
    expect((await credential()).flowState).toBeNull();
  });

  it('drops tokens when the server URL changes, since the grant was for the old resource', async () => {
    await addOAuthServer();
    await connect();
    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: `${remote.baseUrl}/other/mcp`,
      authType: 'oauth',
    });

    const moved = await credential();
    expect(moved.accessToken).toBeNull();
    expect(moved.refreshToken).toBeNull();
  });

  it('deletes the grant when the server stops using OAuth, and on disconnect', async () => {
    await addOAuthServer();
    await connect();

    await scope.disconnectScopeMcpOAuth(scope.GLOBAL_SCOPE, 'remote');
    const disconnected = await credential();
    expect(disconnected.accessToken).toBeNull();
    expect(disconnected.refreshToken).toBeNull();
    // The client registration survives, so reconnecting doesn't re-register.
    expect(disconnected.clientId).toBe('registered-client');

    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: remote.mcpUrl,
      authType: 'headers',
    });
    expect(await testPrisma.mcpOAuth.count()).toBe(0);
  });

  it('reports an expired token with no refresh token instead of handing it back', async () => {
    remote.issuedRefreshToken = undefined as unknown as string;
    await addOAuthServer();
    await connect();
    await testPrisma.mcpOAuth.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });

    const row = await credential();
    expect(row.refreshToken).toBeNull();
    expect(await oauth.ensureMcpAccessToken(row.id)).toBeNull();

    const stale = await credential();
    expect(stale.accessToken).toBeNull();
    expect(oauth.formatOAuthStatus(stale).state).toBe('error');
  });

  it('invalidates tokens when the manual client ID changes', async () => {
    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: remote.mcpUrl,
      authType: 'oauth',
      oauth: { clientId: 'client-a', clientSecret: 's', scope: '' },
    });
    await connect();
    expect((await credential()).accessToken).not.toBeNull();

    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: remote.mcpUrl,
      authType: 'oauth',
      oauth: { clientId: 'client-b', clientSecret: '', scope: '' },
    });
    const rotated = await credential();
    expect(rotated.clientId).toBe('client-b');
    expect(rotated.accessToken).toBeNull();
    // The secret entered for client-a must not silently authenticate client-b.
    expect(rotated.refreshToken).toBeNull();
  });

  it('clears a manual client and its secret when the field is emptied', async () => {
    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: remote.mcpUrl,
      authType: 'oauth',
      oauth: { clientId: 'client-a', clientSecret: 's', scope: '' },
    });
    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: remote.mcpUrl,
      authType: 'oauth',
      oauth: { clientId: '', clientSecret: '', scope: '' },
    });

    const cleared = await credential();
    expect(cleared.clientId).toBeNull();
    expect(cleared.clientSecret).toBeNull();
    expect(cleared.clientIdIsManual).toBe(false);

    // With nothing pinned, the next connect registers dynamically again.
    await scope.startScopeMcpOAuth(scope.GLOBAL_SCOPE, 'remote', APP_ORIGIN);
    expect(remote.registrations).toHaveLength(1);
  });

  it('keeps a dynamically registered client across an unrelated edit', async () => {
    await addOAuthServer();
    await connect();
    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: remote.mcpUrl,
      authType: 'oauth',
      headers: { 'X-Extra': { value: 'v', isSecret: false } },
      oauth: { clientId: '', clientSecret: '', scope: '' },
    });

    const kept = await credential();
    expect(kept.clientId).toBe('registered-client');
    expect(kept.accessToken).not.toBeNull();
  });

  it('drops the OAuth config of a save whose server row was overwritten by a later save', async () => {
    const otherUrl = `${remote.baseUrl}/other/mcp`;
    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: otherUrl,
      authType: 'oauth',
      oauth: { clientId: 'client-b', clientSecret: 'secret-b', scope: 'b' },
    });
    const { id } = await testPrisma.mcpServer.findFirstOrThrow({ where: { name: 'remote' } });

    // A save that wrote its row before the one above, but syncs after it.
    await oauth.syncMcpOAuthConfig({
      mcpServerId: id,
      server: { type: 'http', url: remote.mcpUrl, authType: 'oauth' },
      clientId: 'client-a',
      clientSecret: 'secret-a',
      scope: 'a',
    });

    const row = await credential();
    expect(row.clientId).toBe('client-b');
    expect(crypto.decrypt(row.clientSecret!)).toBe('secret-b');
    expect(row.scope).toBe('b');
  });

  it('drops the OAuth config of a superseded save to the same URL over another transport', async () => {
    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'sse',
      url: remote.mcpUrl,
      authType: 'oauth',
      oauth: { clientId: 'client-b', clientSecret: '', scope: '' },
    });
    const { id } = await testPrisma.mcpServer.findFirstOrThrow({ where: { name: 'remote' } });

    await oauth.syncMcpOAuthConfig({
      mcpServerId: id,
      server: { type: 'http', url: remote.mcpUrl, authType: 'oauth' },
      clientId: 'client-a',
      clientSecret: '',
      scope: '',
    });

    expect((await credential()).clientId).toBe('client-b');
  });

  it('keeps the grant when a stale non-OAuth save syncs after a later OAuth save', async () => {
    await addOAuthServer();
    await connect();
    const { id } = await testPrisma.mcpServer.findFirstOrThrow({ where: { name: 'remote' } });

    await oauth.syncMcpOAuthConfig({
      mcpServerId: id,
      server: { type: 'http', url: remote.mcpUrl, authType: 'headers' },
      clientId: '',
      clientSecret: '',
      scope: '',
    });

    expect((await credential()).accessToken).not.toBeNull();
  });

  it('keeps a manual client secret when a later save leaves it blank', async () => {
    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: remote.mcpUrl,
      authType: 'oauth',
      oauth: { clientId: 'client-a', clientSecret: 's', scope: '' },
    });
    await connect();
    await scope.upsertMcpServer(scope.GLOBAL_SCOPE, {
      name: 'remote',
      type: 'http',
      url: remote.mcpUrl,
      authType: 'oauth',
      oauth: { clientId: 'client-a', clientSecret: '', scope: 'read' },
    });

    const row = await credential();
    expect(crypto.decrypt(row.clientSecret!)).toBe('s');
    expect(row.scope).toBe('read');
    expect(row.accessToken).not.toBeNull();
  });

  it('exposes the grant to per-repo settings, not just global ones', async () => {
    const repo = await testPrisma.repoSettings.create({ data: { repoFullName: 'o/r' } });
    const repoScope = { repoSettingsId: repo.id };
    await scope.upsertMcpServer(repoScope, {
      name: 'remote',
      type: 'http',
      url: remote.mcpUrl,
      authType: 'oauth',
    });
    const { authorizeUrl } = await scope.startScopeMcpOAuth(repoScope, 'remote', APP_ORIGIN);
    const { state, code } = remote.approve(authorizeUrl);
    await oauth.completeMcpOAuthFlow({ state, code });

    const { mcpServers } = await scope.listScopeSettings(repoScope);
    expect(mcpServers[0].oauth).toMatchObject({ state: 'connected' });

    const merger = await import('./settings-merger');
    const settings = await merger.loadMergedSessionSettings(randomUUID(), {
      ...NO_REPO_SESSION,
      repoFullName: 'o/r',
    });
    expect(settings.mcpServers[0]).toMatchObject({
      headers: { Authorization: 'Bearer access-1' },
    });
  });

  it('consumes the state so a duplicated callback cannot exchange the code twice', async () => {
    await addOAuthServer();
    const { authorizeUrl } = await scope.startScopeMcpOAuth(
      scope.GLOBAL_SCOPE,
      'remote',
      APP_ORIGIN
    );
    const { state, code } = remote.approve(authorizeUrl);

    const outcomes = await Promise.allSettled([
      oauth.completeMcpOAuthFlow({ state, code }),
      oauth.completeMcpOAuthFlow({ state, code }),
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(remote.tokenRequests).toHaveLength(1);

    const row = await credential();
    expect(crypto.decrypt(row.accessToken!)).toBe('access-1');
    expect(row.lastError).toBeNull();
  });

  it('clears the pending flow when the user declines at the consent screen', async () => {
    await addOAuthServer();
    const { authorizeUrl } = await scope.startScopeMcpOAuth(
      scope.GLOBAL_SCOPE,
      'remote',
      APP_ORIGIN
    );
    const state = new URL(authorizeUrl).searchParams.get('state')!;

    await oauth.abandonMcpOAuthFlow(state, 'access_denied');
    const abandoned = await credential();
    expect(abandoned.flowState).toBeNull();
    expect(abandoned.codeVerifier).toBeNull();
    expect(abandoned.lastError).toBe('access_denied');
  });

  it('refuses an authorization endpoint that is not http(s)', async () => {
    // `new URL()` parses `javascript:` happily, and the authorization endpoint is
    // what the browser gets navigated to -- so the metadata must be rejected
    // outright rather than merely failing later.
    remote.hostileAuthorizationEndpoint = 'javascript:alert(1)';
    await addOAuthServer();

    await expect(
      scope.startScopeMcpOAuth(scope.GLOBAL_SCOPE, 'remote', APP_ORIGIN)
    ).rejects.toThrow();
    // The document was discarded and no flow was started, so nothing hostile
    // was ever handed to the browser.
    expect((await credential()).flowState).toBeNull();
  });

  it('cascades the grant away with the server row', async () => {
    await addOAuthServer();
    await connect();
    await scope.deleteMcpServer(scope.GLOBAL_SCOPE, 'remote');
    expect(await testPrisma.mcpOAuth.count()).toBe(0);
  });
});
