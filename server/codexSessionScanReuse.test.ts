import assert from 'node:assert/strict';
import fs, { promises as files } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

test('catalog refresh leaves unchanged archive files closed and sees new, changed and deleted rollouts', async t => {
  const root = await files.mkdtemp(path.join(os.tmpdir(), 'code-ai-session-scan-reuse-'));
  t.after(() => files.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const codexHome = path.join(root, 'home');
  const sessions = path.join(codexHome, 'sessions');
  const archive = path.join(root, 'detached-archive');
  await files.mkdir(sessions, { recursive: true });
  await files.mkdir(archive);
  const profileId = 'scan-reuse';
  const id = (value: number) => `11111111-2222-4333-8444-${String(value).padStart(12, '0')}`;
  const archived = path.join(archive, `rollout-${id(1)}.jsonl`);
  const active = path.join(sessions, `rollout-${id(2)}.jsonl`);
  const deleted = path.join(sessions, `rollout-${id(3)}.jsonl`);
  const added = path.join(sessions, `rollout-${id(4)}.jsonl`);
  const timestamp = '2026-12-05T18:00:00.000Z';
  const rollout = (sessionId: string, cwd: string) => JSON.stringify({
    type: 'session_meta', timestamp,
    payload: { id: sessionId, timestamp, cwd, source: 'cli' },
  }) + '\n';
  await Promise.all([
    files.writeFile(archived, rollout(id(1), root)),
    files.writeFile(active, rollout(id(2), root + '/a')),
    files.writeFile(deleted, rollout(id(3), root)),
  ]);
  const initialMtime = new Date(timestamp);
  await files.utimes(active, initialMtime, initialMtime);
  process.env.CODEX_APP_ROOT = root;
  process.env.CODEX_STORAGE_ROOT = path.join(root, 'state');
  process.env.CODEX_QUEUE_DISABLE_EXECUTION = '1';
  process.env.CODEX_PROFILES_JSON = JSON.stringify([{
    id: profileId, label: 'Scan reuse', provider: 'codex', codexHome, workspaceCwd: root,
    sessionArchiveRoots: [archive],
  }]);
  delete process.env.CODE_AI_CODEX_SHARED_OWNER_PROFILES;
  const originalReadStream = fs.createReadStream;
  const opened = new Map<string, number>();
  const monitor = t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof fs.createReadStream>) => {
    if (typeof args[0] === 'string') opened.set(args[0], (opened.get(args[0]) ?? 0) + 1);
    return originalReadStream(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { monitor.mock.restore(); syncBuiltinESMExports(); });
  const service = await import('./codexService.js');
  assert.equal((await service.listCodexSessions(profileId)).length, 3);
  assert.ok(opened.get(archived), 'the initial listing parses the archive');
  opened.clear();

  const previous = await files.stat(active);
  await files.writeFile(active, rollout(id(2), root + '/b'));
  await files.utimes(active, previous.atime, previous.mtime);
  const changed = await files.stat(active);
  assert.equal(changed.ino, previous.ino);
  assert.equal(changed.size, previous.size);
  assert.equal(changed.mtimeMs, previous.mtimeMs);
  assert.notEqual(changed.ctimeMs, previous.ctimeMs);
  await files.unlink(deleted);
  await files.writeFile(added, rollout(id(4), root));
  service.observeCodexNativeFailure(profileId);
  const deadline = Date.now() + 3_000;
  let rows = await service.listCodexSessions(profileId);
  while (!rows.some(row => row.id === id(4)) && Date.now() < deadline) {
    await wait(25);
    rows = await service.listCodexSessions(profileId);
  }
  assert.deepEqual(rows.map(row => row.id).sort(), [id(1), id(2), id(4)]);
  assert.equal(rows.find(row => row.id === id(2))?.cwd, root + '/b');
  assert.ok(opened.get(active), 'an in-place change still rereads metadata');
  assert.ok(opened.get(added), 'a new rollout is read');
  assert.equal(opened.get(archived), undefined, 'an unchanged archived rollout is never reopened on refresh');
});
