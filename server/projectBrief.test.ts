import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';
import { ProjectBriefs, projectKey, composerText, briefContext, withoutBriefContext, readingRule, type BriefEdit, type BriefEditor } from './projectBrief.js';
import { ensureBriefRule } from './projectBriefAgent.js';

test('one conditional reading rule preserves existing instructions and rejects a symlink', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'brief-rule-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'AGENTS.md');
  await fs.writeFile(file, 'original');
  await Promise.all([ensureBriefRule(home), ensureBriefRule(home)]);
  const contents = await fs.readFile(file, 'utf8');
  assert.ok(contents.startsWith('original'));
  assert.equal(contents.split(readingRule).length, 2);
  const other = await fs.mkdtemp(path.join(home, 'other-'));
  await fs.symlink(file, path.join(other, 'AGENTS.md'));
  await assert.rejects(ensureBriefRule(other));
});

async function fixture(t: TestContext, editor: BriefEditor) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'brief-fixture-'));
  const root = path.join(cwd, 'private');
  const mode = { projectBriefEnabled: true, projectBriefEpoch: '' };
  const service = new ProjectBriefs(root, async () => ({ ...mode }), editor);
  t.after(async () => { await service.close(); await fs.rm(cwd, { force: true, recursive: true }); });
  const make = (id: string, text: string): BriefEdit => ({ id, profileId: 'owner', cwd, model: null,
    sessionId: 'chat-' + id, epoch: '', messages: [{ text, at: '2026-01-01T10:00:00Z' }] });
  return { cwd, root, make, mode, service };
}

test('only original composer messages are candidates, not selection instructions or generated previews', () => {
  assert.equal(composerText('real\n\nprivate selection', 'real'), 'real');
  assert.equal(composerText('private selection', ''), '');
  assert.equal(composerText('auto continuation', 'different preview'), '');
  assert.equal(composerText('plain'), 'plain');
});

test('brief stays out of displayed user messages, including turns with attachments', () => {
  const files = '\n\nAttached files available in the workspace:\n- sample.txt';
  const withBrief = 'real message\n\n' + briefContext('one\ntwo "quoted"');
  assert.equal(withoutBriefContext(withBrief), 'real message');
  assert.equal(withoutBriefContext(withBrief + files), 'real message' + files);
  assert.equal(withoutBriefContext(withBrief + '\nmore user text'), withBrief + '\nmore user text');
});

test('parallel chats update a single brief in order; duplicate delivery and restart do not replay', async t => {
  const calls: string[] = [];
  const { service, root, make, cwd } = await fixture(t, async (job, current) => {
    calls.push(job.id);
    await new Promise(resolve => setImmediate(resolve));
    return current.text + job.messages.map(m => m.text).join('');
  });
  const first = make('1', 'a');
  first.messages.push({ text: 'b', at: '2026-01-01T10:01:00Z' });
  service.submit(first);
  service.submit(first);
  service.submit(make('2', 'c'));
  await service.idle();
  assert.deepEqual(calls, ['1', '2']);
  const latest = service.read('owner', cwd);
  assert.equal(latest.text, 'abc');
  assert.equal(latest.through, first.messages[1].at);
  assert.equal(service.read('other', cwd).text, '');
  assert.equal(service.read('owner', root).text, '');
  await fs.symlink(cwd, path.join(root, 'alias'));
  assert.equal(service.read('owner', path.join(root, 'alias')).text, 'abc');
  await service.close();
  service.start();
  service.submit(first);
  await service.idle();
  assert.deepEqual(calls, ['1', '2']);
  assert.deepEqual(service.read('owner', cwd), latest);
  const next = await service.prepare('owner', 'other-session', cwd);
  assert.match(next!.context, /abc/);
  assert.match(next!.context, /רקע בלבד/);
});

test('a follow-up arriving during the save reads the new brief; other projects do not wait', async t => {
  let release!: () => void;
  const { service, make, cwd, root } = await fixture(t, () => new Promise(resolve => {
    release = () => resolve('fresh brief');
  }));
  service.submit(make('one', 'goal'));
  const waiting = service.prepare('owner', 'other-session', cwd);
  assert.equal((await service.prepare('owner', 'unrelated', root))?.context, '');
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.match((await waiting)!.context, /fresh brief/);
});

test('a slow editor does not stall the next send or present an in-flight brief as current', async t => {
  let release!: () => void;
  const { service, make, cwd } = await fixture(t, () => new Promise(resolve => {
    release = () => resolve('fresh brief');
  }));
  service.submit(make('one', 'goal'));
  const started = Date.now();
  try {
    const current = await service.prepare('owner', 'other-session', cwd);
    assert.ok(Date.now() - started < 1000);
    assert.match(current!.context, /חסר עדכון/);
  } finally { release(); }
  await service.idle();
  assert.match((await service.prepare('owner', 'other-session', cwd))!.context, /fresh brief/);
});

test('existing brief is retained, direct and automatic updates serialize and private inputs stay out of the folder chat', async t => {
  const { service, make, cwd, root } = await fixture(t, async (job, current) =>
    current.text + ' ' + job.messages[0].text);
  await fs.mkdir(root);
  const db = new DatabaseSync(path.join(root, 'briefs.sqlite'));
  db.exec(`CREATE TABLE briefs(project TEXT PRIMARY KEY, text TEXT NOT NULL, updatedAt TEXT, through TEXT) STRICT;
    CREATE TABLE edits(id TEXT PRIMARY KEY, project TEXT NOT NULL, state TEXT NOT NULL, payload TEXT) STRICT;`);
  db.prepare('INSERT INTO briefs VALUES(?,?,NULL,NULL)').run(projectKey('owner', cwd), 'existing');
  db.close();
  service.start();
  assert.equal(service.read('owner', cwd).text, 'existing');
  service.submit(make('one', 'background'));
  service.direct('owner', cwd, 'ticket', 'correction');
  service.direct('owner', cwd, 'ticket', 'correction');
  assert.throws(() => service.direct('owner', cwd, 'ticket', 'different'));
  await service.idle();
  const view = service.conversation('owner', cwd);
  assert.equal(view.text, 'existing background correction');
  assert.deepEqual(view.messages.map(m => m.text), ['correction']);
  assert.deepEqual(service.conversation('owner', root).messages, []);
  assert.deepEqual(service.conversation('other', cwd).messages, []);
});

test('opting out during an edit suppresses read and commit even after re-enabling', async t => {
  let resolve!: (value: string) => void;
  const { service, cwd, mode, make } = await fixture(t, () => new Promise(done => { resolve = done; }));
  service.submit(make('1', 'private'));
  await new Promise(done => setImmediate(done));
  mode.projectBriefEnabled = false;
  mode.projectBriefEpoch = 'optout';
  assert.equal(await service.prepare('owner', 'chat-1', cwd), null);
  mode.projectBriefEnabled = true;
  resolve('should not be stored');
  await service.idle();
  assert.equal(service.read('owner', cwd).text, '');
  assert.equal(service.read('owner', cwd).status, 'skipped');
});

test('no change, invalid output and editor failure preserve the last good brief', async t => {
  const { service, cwd, make } = await fixture(t, async job => {
    if (job.id === 'error') throw new Error('test error');
    return job.messages[0].text;
  });
  service.submit(make('1', 'current'));
  await service.idle();
  const good = service.read('owner', cwd);
  service.submit(make('2', 'NO_CHANGE'));
  await service.idle();
  const checked = service.read('owner', cwd);
  assert.equal(checked.status, 'unchanged');
  assert.equal(checked.updatedAt, good.updatedAt);
  assert.equal(checked.text, good.text);
  assert.ok(checked.checkedAt);
  for (const [id, input] of [['3', ''], ['4', 'x'.repeat(5000)], ['error', 'ignore']]) {
    service.submit(make(id, input));
    await service.idle();
    assert.deepEqual(service.read('owner', cwd), { ...checked, status: 'failed' });
  }
});
