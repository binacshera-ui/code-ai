import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import express from 'express';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

async function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected a TCP server address'));
        return;
      }
      resolve(address.port);
    });
  });
}

test('reverse-tunnel routing reuses fresh health and revalidates after a failed exchange', async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'code-ai-remote-host-test-'));
  const registryPath = path.join(temporaryRoot, 'remote-hosts.json');
  let token = 'test-token-with-at-least-twenty-four-characters';
  let healthRequests = 0;
  let failedWrites = 0;
  const fakeAgent = http.createServer((request, response) => {
    const tokenMatches = request.headers['x-code-ai-remote-token'] === token;
    if (request.url === '/api/codex/remote-agent/health' && tokenMatches) {
      healthRequests += 1;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        ok: true,
        hostname: 'personal-computer',
        version: '1.0.0',
        codexVersion: 'codex-cli 0.145.0',
        checkedAt: new Date().toISOString(),
        profiles: [{
          id: 'personal-codex',
          label: 'Personal Codex',
          provider: 'codex',
          mode: 'standard',
          authenticated: true,
        }],
      }));
      return;
    }
    if (tokenMatches) {
      if (request.url === '/api/codex/session-triggers/connection-drop/fire') {
        failedWrites += 1;
        request.socket.destroy();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        ok: true,
        method: request.method,
        url: request.url,
        tokenAccepted: true,
        proxiedBy: request.headers['x-code-ai-proxied-by'] || null,
        proxiedOwner: request.headers['x-code-ai-proxied-owner'] || null,
        authorizationReceived: Boolean(request.headers.authorization),
      }));
      return;
    }
    response.statusCode = 401;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ error: 'unauthorized' }));
  });
  const localPort = await listen(fakeAgent);
  t.after(() => {
    fakeAgent.closeAllConnections();
    fakeAgent.close();
    return rm(temporaryRoot, { recursive: true, force: true });
  });

  process.env.CODEX_REMOTE_HOSTS_FILE = registryPath;
  await writeFile(registryPath, JSON.stringify({
    version: 1,
    hosts: [{
      id: 'personal',
      label: 'המחשב האישי',
      transport: 'reverse-tunnel',
      enabled: true,
      token,
      localHost: '127.0.0.1',
      localPort,
    }],
  }));

  const registry = await import('./remoteHostRegistry.js');
  const servers = await registry.listCodeAiServers({ refresh: true });
  const personal = servers.find((server) => server.id === 'personal');
  assert.ok(personal);
  assert.equal(personal.status, 'online');
  assert.equal(personal.profileCount, 1);
  assert.equal(personal.authenticatedProfileCount, 1);
  assert.equal(personal.hostname, 'personal-computer');
  assert.equal('token' in personal, false);
  assert.equal(healthRequests, 1, 'an explicit refresh makes one health request');

  const { createRemoteHostProxyMiddleware } = await import('./remoteHostProxy.js');
  const controlApp = express();
  controlApp.use(express.json());
  let accessChecks = 0;
  controlApp.use('/api/codex', createRemoteHostProxyMiddleware((_req, _res, next) => {
    accessChecks += 1;
    next();
  }));
  controlApp.use('/api/codex', (_req, response) => {
    response.json({ local: true });
  });
  const controlServer = http.createServer(controlApp);
  const controlPort = await listen(controlServer);
  t.after(() => {
    registry.shutdownRemoteHostTunnels();
    controlServer.closeAllConnections();
    controlServer.close();
  });

  const proxiedResponse = await fetch(`http://127.0.0.1:${controlPort}/api/codex/profiles`, {
    headers: {
      'x-code-ai-server-id': 'personal',
      'x-code-ai-remote-token': 'client-must-not-control-this-token',
      'x-code-ai-proxied-owner': 'client-must-not-control-this-owner',
      authorization: 'Bearer client-credential-must-not-be-forwarded',
    },
  });
  assert.equal(proxiedResponse.status, 200);
  const proxiedBody = await proxiedResponse.json() as Record<string, unknown>;
  assert.equal(proxiedBody.url, '/api/codex/profiles');
  assert.equal(proxiedBody.tokenAccepted, true);
  assert.equal(proxiedBody.proxiedBy, 'code-ai-control-plane');
  assert.match(String(proxiedBody.proxiedOwner), /^[a-f0-9]{64}$/);
  assert.notEqual(proxiedBody.proxiedOwner, 'client-must-not-control-this-owner');
  assert.equal(proxiedBody.authorizationReceived, false);
  assert.equal(accessChecks, 1);

  const triggerResponse = await fetch(
    `http://127.0.0.1:${controlPort}/api/codex/session-triggers/trigger-1/fire?token=public-trigger-token&server=personal`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'wake the remote session' }),
    }
  );
  assert.equal(triggerResponse.status, 200);
  const triggerBody = await triggerResponse.json() as Record<string, unknown>;
  assert.equal(
    triggerBody.url,
    '/api/codex/session-triggers/trigger-1/fire?token=public-trigger-token'
  );
  assert.equal(triggerBody.tokenAccepted, true);
  assert.equal(accessChecks, 1, 'public trigger auth must be delegated to the remote trigger token');
  assert.equal(healthRequests, 1, 'normal requests reuse the verified endpoint');

  const dropped = await fetch(
    `http://127.0.0.1:${controlPort}/api/codex/session-triggers/connection-drop/fire?server=personal`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
  );
  assert.equal(dropped.status, 502);
  await dropped.json();
  assert.equal(failedWrites, 1, 'an indeterminate write is never replayed');
  assert.equal(healthRequests, 1, 'the failed request used the prior verified endpoint');

  const next = await fetch(`http://127.0.0.1:${controlPort}/api/codex/profiles`, {
    headers: { 'x-code-ai-server-id': 'personal' },
  });
  assert.equal(next.status, 200);
  await next.json();
  assert.equal(healthRequests, 2, 'the next request revalidates after transport failure');

  const hosts = await registry.listRemoteHostConfigs();
  token = 'rotated-test-token-with-at-least-twenty-four-characters';
  await registry.writeRemoteHostRegistry(hosts.map(host => ({ ...host, token })));
  const afterRotation = await fetch(`http://127.0.0.1:${controlPort}/api/codex/profiles`, {
    headers: { 'x-code-ai-server-id': 'personal' },
  });
  assert.equal(afterRotation.status, 200);
  await afterRotation.json();
  assert.equal(healthRequests, 3, 'a previous validation cannot authorize a rotated token');

  await registry.refreshRemoteHostHealth('personal');
  assert.equal(healthRequests, 4, 'manual refresh bypasses the endpoint TTL');

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(10_001);
  await Promise.all([registry.ensureRemoteHostEndpoint('personal'), registry.ensureRemoteHostEndpoint('personal')]);
  assert.equal(healthRequests, 5, 'concurrent requests after expiry share one validation');
});
