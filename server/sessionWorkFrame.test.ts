import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import express from 'express';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'code-ai-frame-fixture-'));
test.after(() => fs.rm(root, { recursive: true, force: true }));
const source = process.cwd();
const home = path.join(root, 'profile');
await fs.mkdir(home, { mode: 0o700 });
process.env.CODEX_STORAGE_ROOT = root;
process.env.CODEX_APP_ROOT = source;
process.env.CODEX_PROFILES_JSON = JSON.stringify([{ id: 'fixture', label: 'Fixture', provider: 'codex', codexHome: home, workspaceCwd: root }]);
process.env.SESSION_SECRET = 'fixture-secret-for-local-test-only';
const { workFrames, createWorkFrameStore } = await import('./sessionWorkFrame.js');
const { buildWorkFramePrompt, workFrameGrants } = await import('./codexWorkFrameRuntime.js');
const { createWorkFrameRouter, createWorkFrameControlHandler } = await import('./codexWorkFrameRoutes.js');
const scope = { profileId: 'fixture', sessionKey: 'draft:fixture' };

test('isolated UI and scoped agent command manage the same durable frame across draft promotion', async t => {
  const app = express();
  app.use(express.json());
  app.post('/api/codex/work-frame-control', createWorkFrameControlHandler());
  let canonical: string | null = null;
  app.use('/api/codex', createWorkFrameRouter((req, res, next) => {
    if (req.headers['x-fixture-ui'] === 'allowed') next();
    else res.sendStatus(401);
  }, id => id === scope.profileId || id === 'other-profile', async key => key === scope.sessionKey ? canonical : null));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;
  process.env.PORT = String(port);
  const endpoint = `http://127.0.0.1:${port}/api/codex/session-work-frame`;
  const request = (mutation?: object, target = scope) => fetch(mutation ? endpoint : `${endpoint}?${new URLSearchParams(target)}`, {
    headers: { 'x-fixture-ui': 'allowed', 'content-type': 'application/json' },
    ...(mutation ? { method: 'POST', body: JSON.stringify({ ...target, mutation }) } : {}),
  });
  const get = async (target = scope) => (await (await request(undefined, target)).json()).frame;
  const save = async (mutation: object, target = scope) => {
    const response = await request(mutation, target);
    assert.equal(response.status, 200);
    return (await response.json()).frame;
  };
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal(await buildWorkFramePrompt(scope, scope.profileId), null);
  assert.deepEqual(await get(), { enabled: false, artifacts: [] });
  assert.equal((await save({ action: 'configure', enabled: true })).enabled, true);
  await save({ action: 'upsert', title: 'סקירה', summary: 'תוצר שהמשתמש הוסיף', reference: 'docs/overview.md' });
  const skill = await buildWorkFramePrompt(scope, scope.profileId);
  assert.match(skill!, /Work-frame command for this conversation/);
  assert.doesNotMatch(skill!, /fixture-secret|תוצר שהמשתמש הוסיף/);
  const dir = path.join(home, 'code-ai-work-frames');
  const [capability] = await fs.readdir(dir);
  const capabilityPath = path.join(dir, capability);
  if (process.platform !== 'win32') assert.equal((await fs.stat(capabilityPath)).mode & 0o777, 0o600);
  const tool = async (action: string, input?: object) => {
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(source, 'server/codexWorkFrameTool.mjs'),
      capabilityPath, action, ...(input ? ['--json', JSON.stringify(input)] : [])]);
    return JSON.parse(stdout).frame;
  };
  const artifact = (await tool('list')).artifacts[0];
  const edited = { id: artifact.id, expectedRevision: artifact.revision,
    title: 'סקירה מעודכנת', summary: 'הסוכן עדכן', reference: 'https://example.test/report' };
  const after = await tool('upsert', edited);
  assert.equal(after.artifacts[0].source, 'agent');
  assert.equal(after.artifacts[0].revision, 2);
  assert.equal((await request({ action: 'upsert', ...edited })).status, 409);
  assert.equal((await request({ action: 'upsert', title: 'קישור לא מוכר', reference: 'javascript:alert(1)' })).status, 400);
  assert.deepEqual(await get({ ...scope, profileId: 'other-profile' }), { enabled: false, artifacts: [] });
  assert.deepEqual(await get({ ...scope, sessionKey: 'separate-thread' }), { enabled: false, artifacts: [] });

  canonical = 'native-thread-fixture';
  const resolved = { ...scope, sessionKey: canonical };
  assert.deepEqual(await get(), after);
  assert.deepEqual(await get(resolved), after);
  assert.deepEqual(await tool('list'), after);
  assert.deepEqual(await createWorkFrameStore(root).read(resolved), after);
  const off = await save({ action: 'configure', enabled: false }, resolved);
  assert.deepEqual(off.artifacts, after.artifacts);
  await assert.rejects(() => tool('upsert', { title: 'לא נשמר' }), /אינה פעילה/);
  assert.equal(await buildWorkFramePrompt(resolved, scope.profileId), null);
  await save({ action: 'configure', enabled: true }, resolved);
  const removed = await tool('remove', { id: artifact.id, expectedRevision: 2 });
  assert.deepEqual(removed, { enabled: true, artifacts: [] });
  await workFrames.remove(resolved);
  await assert.rejects(() => tool('list'), /אינה פעילה/);
});

test('capability authentication rejects altered signatures and expired grants', () => {
  let now = 100;
  const grants = workFrameGrants('fixture-secret', () => now);
  const token = grants.issue(scope, 'fixture-record');
  assert.equal(grants.verify(token).recordId, 'fixture-record');
  assert.throws(() => grants.verify((token[0] === 'x' ? 'y' : 'x') + token.slice(1)), { statusCode: 403 });
  now += 8 * 24 * 60 * 60 * 1000;
  assert.throws(() => grants.verify(token), { statusCode: 403 });
});
