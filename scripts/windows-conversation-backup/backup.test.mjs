import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { allowedPath, validateInventory, inspectJsonl, configureBackup, loadPrivateConfig, SOURCE } from './backup.mjs';

const syntheticConfig = { source: { computer:'TESTPC', user:'fixture', root:'C:/Users/fixture/.codex',
  alias:'fixture-ssh', config:'/fixture/ssh-config', id:'fixture-source' }, root:'/fixture/backups', passwordFile:'/fixture/password' };
configureBackup(syntheticConfig);

test('private settings are validated and injection is rejected', async () => {
  for (const patch of [ { root:'relative' }, { passwordFile:'relative' },
    { source:{...syntheticConfig.source,user:"x';exit 0;#"} },
    { source:{...syntheticConfig.source,root:'C:/Users/../escape'} } ]) {
    assert.throws(() => configureBackup({...syntheticConfig,...patch}), /INVALID_PRIVATE_CONFIG/);
  }
  await assert.rejects(loadPrivateConfig('relative'), /PRIVATE_CONFIG_REQUIRED/);
  configureBackup(syntheticConfig);
});

test('private config requires a root-owned restricted file and rejects symlinks', { skip: process.getuid?.() !== 0 }, async () => {
  const dir = await fs.mkdtemp('/var/lib/windows-backup-config-fixture-');
  const configFile = path.join(dir, 'config.json');
  try {
    await fs.writeFile(configFile, JSON.stringify(syntheticConfig), { mode:0o600 });
    assert.equal((await loadPrivateConfig(configFile)).source.id, syntheticConfig.source.id);
    await fs.chmod(configFile, 0o644);
    await assert.rejects(loadPrivateConfig(configFile), /PRIVATE_CONFIG_UNSAFE/);
    await fs.chmod(configFile, 0o600);
    const link=path.join(dir,'link.json');await fs.symlink(configFile,link);
    await assert.rejects(loadPrivateConfig(link), /PRIVATE_CONFIG_UNAVAILABLE/);
  } finally { configureBackup(syntheticConfig); await fs.rm(dir,{recursive:true}); }
});

test('allowlist contains conversations and indexes only', () => {
  for (const p of ['sessions/2026/10/08/rollout-2026-10-08-abc.jsonl',
    'archived_sessions/rollout-abc.jsonl', 'session_index.jsonl', 'history.jsonl']) assert.equal(allowedPath(p), true);
  for (const p of ['auth.json', 'config.toml', '../history.jsonl', '/history.jsonl',
    'sessions/../auth.json', 'C:/Users/user/.codex/history.jsonl', 'sessions/keys.jsonl',
    'sessions/2026/10/08/rollout-x.jsonl\n', 'sessions/2026/10/08/rollout-"x.jsonl']) assert.equal(allowedPath(p), false);
});
test('rejects other machines, other users, other roots and empty inventory', () => {
  const data = { computer: 'testpc', user: 'fixture', root: SOURCE.root,
    files: [{ path: 'sessions/2026/10/08/rollout-abc.jsonl', bytes: 30 }] };
  assert.equal(validateInventory(data), data);
  for (const patch of [{ computer: 'BEAM' }, { user: 'user' }, { root: 'C:/other' },
    { files: [] }, { files: [{ path: 'auth.json', bytes: 1 }] },
    { files: [...data.files, ...data.files] }]) assert.throws(() => validateInventory({ ...data, ...patch }));
});
test('validates complete records, retains unfinished tail and hashes exact bytes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'windows-history-unit-'));
  const file = path.join(dir, 'synthetic.jsonl');
  try {
    await fs.writeFile(file, '{"type":"session_meta"}\n{"message":"synthetic"}\n{"partial":');
    const result = await inspectJsonl(file);
    assert.equal(result.records, 2);
    assert.equal(result.trailingPartialBytes, 11);
    assert.match(result.sha256, /^[a-f0-9]{64}$/);
    await fs.writeFile(file, '{"complete":true}\nnot-json\n');
    await assert.rejects(inspectJsonl(file), /INVALID_COMPLETE_JSONL_RECORD/);
    await fs.writeFile(file, '{"complete":true}');
    assert.equal((await inspectJsonl(file)).records, 1);
  } finally { await fs.rm(dir, { recursive: true }); }
});

test('cache is usable only when tied to the latest successful snapshot and content is intact', async () => {
  const { loadCaptureCache, cloneVerifiedCacheFile } = await import('./backup.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'windows-cache-fixture-'));
  const snap = 'a'.repeat(64), rel = 'sessions/rollout-fixture.jsonl';
  const generation = `capture-cache-${snap}`;
  try {
    await fs.mkdir(path.join(dir, generation, 'sessions'), { recursive: true });
    await fs.writeFile(path.join(dir, generation, rel), '{"v":1}\n');
    const proof = await inspectJsonl(path.join(dir, generation, rel));
    await fs.writeFile(path.join(dir, generation, 'capture-manifest.json'), JSON.stringify({sourceId:SOURCE.id,files:[{path:rel,...proof}]}));
    await fs.writeFile(path.join(dir, 'last-success.json'), JSON.stringify({status:'ok',sourceId:SOURCE.id,snapshotId:snap}));
    await fs.writeFile(path.join(dir, 'capture-cache-current.json'), JSON.stringify({snapshotId:snap,directory:generation}));
    const cache = await loadCaptureCache(dir); assert.ok(cache);
    const dest = path.join(dir, 'next', rel);
    const clone = await cloneVerifiedCacheFile(cache, rel, dest);
    if (clone) {
      assert.ok(Math.abs((await fs.stat(dest)).mtimeMs - (await fs.stat(path.join(dir, generation, rel))).mtimeMs) < 1);
      await fs.appendFile(dest, '{"v":2}\n');
      assert.equal(await fs.readFile(path.join(dir, generation, rel), 'utf8'), '{"v":1}\n');
    }
    await fs.writeFile(path.join(dir, 'last-success.json'), JSON.stringify({status:'ok',sourceId:SOURCE.id,snapshotId:'b'.repeat(64)}));
    assert.equal(await loadCaptureCache(dir), null);
  } finally { await fs.rm(dir,{recursive:true}); }
});

test('changed capture transfers only validated suffix and rejects mutation and partial streams', async () => {
  const { downloadChanged } = await import('./backup.mjs');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const crypto = await import('node:crypto');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'windows-range-fixture-'));
  const file = path.join(dir, 'rollout.jsonl'); const old = Buffer.from('{"v":1}\n');
  const hash = data => crypto.createHash('sha256').update(data).digest('hex');
  const fake = (meta, body, code = 0) => () => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    setImmediate(() => { child.stdout.end(Buffer.concat([Buffer.from(JSON.stringify(meta)+'\n'),body])); child.stdout.on('end',()=>child.emit('close',code)); });
    return child;
  };
  try {
    for (const scenario of ['unchanged','append','rewrite','shorter','truncated']) {
      await fs.writeFile(file, old);
      const content = scenario === 'unchanged' ? old : scenario === 'append' ? Buffer.concat([old,Buffer.from('{"v":2}\n')]) : scenario === 'shorter' ? Buffer.from('{}\n') : Buffer.from('{"v":3}\n');
      const offset = scenario === 'unchanged' || scenario === 'append' ? old.length : 0;
      const body = content.subarray(offset);
      const meta = { bytes:content.length, offset, sha256:hash(content) };
      const beforeMtime = (await fs.stat(file)).mtimeMs;
      if (scenario === 'truncated') {
        await assert.rejects(downloadChanged('sessions/rollout-fixture.jsonl',file,{bytes:old.length,sha256:hash(old)},fake(meta,body.subarray(0,2))), /DOWNLOAD_INCOMPLETE/);
      } else {
        const priorProof=await inspectJsonl(file);let inspections=0;
        const inspect=async target=>{inspections++;return inspectJsonl(target);};
        const result=await downloadChanged('sessions/rollout-fixture.jsonl',file,{bytes:old.length,sha256:hash(old),proof:priorProof},fake(meta,body),inspect);
        assert.equal(result.transferred,body.length);assert.deepEqual(await fs.readFile(file),content);
        assert.equal(inspections,scenario === 'unchanged' ? 0 : 1);
        if (scenario === 'unchanged') assert.equal((await fs.stat(file)).mtimeMs, beforeMtime);
        if (scenario === 'rewrite') assert.ok((await fs.stat(file)).mtimeMs > beforeMtime);
      }
    }
    await fs.writeFile(file,old);
    await assert.rejects(downloadChanged('sessions/rollout-fixture.jsonl',file,{bytes:old.length,sha256:hash(old)},fake({bytes:old.length,offset:old.length,sha256:'f'.repeat(64)},Buffer.alloc(0))),/SOURCE_CHANGED_DURING_CAPTURE/);
  } finally { await fs.rm(dir,{recursive:true}); }
});

test('cleanup keeps current, previous, snapshots and unrecognized directories', async () => {
  const { cleanupCaptureCaches } = await import('./backup.mjs');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'windows-cache-cleanup-'));
  const names=['a','b','c','d'].map(x=>'capture-cache-'+x.repeat(64));
  try {
    for(const n of names) await fs.mkdir(path.join(dir,n));
    for(const n of names.slice(0,3)) await fs.writeFile(path.join(dir,n,'cache-generation.json'),JSON.stringify({sourceId:SOURCE.id,snapshotId:n.slice(14)}));
    await fs.mkdir(path.join(dir,'repository'));await fs.mkdir(path.join(dir,'capture-old'));
    await cleanupCaptureCaches(dir,names[0],names[1]);
    const left=await fs.readdir(dir);
    assert.ok(left.includes(names[0]) && left.includes(names[1]) && !left.includes(names[2]) && left.includes(names[3]));
    assert.ok(left.includes('repository') && left.includes('capture-old'));
  } finally { await fs.rm(dir,{recursive:true}); }
});

test('Restic reuses unchanged files across distinct capture directories and restores exact bytes', async () => {
  const { execFileSync } = await import('node:child_process');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'windows-restic-fixture-'));
  const repo=path.join(dir,'repository'),password=path.join(dir,'password');
  const run=(args,cwd)=>execFileSync('/usr/local/bin/restic',['--json','--repo',repo,'--password-file',password,...args],{cwd,encoding:'utf8',env:{PATH:process.env.PATH,HOME:dir}}).trim().split('\n').filter(Boolean).map(JSON.parse);
  try {
    await fs.writeFile(password,'fixture-password',{mode:0o600});run(['init'],dir);
    const data='{"synthetic":true}\n'.repeat(5000);let snapshot;
    for (const name of ['capture-one','capture-two','capture-three']) {
      const stage=path.join(dir,name);await fs.mkdir(stage);
      await fs.writeFile(path.join(stage,'fixture.jsonl'),name === 'capture-three' ? data.replace('true','null') : data);
      await fs.utimes(path.join(stage,'fixture.jsonl'),1000000000,name === 'capture-three' ? 1000000001 : 1000000000);
      const result=run(['backup','--host','fixture','--tag','fixture','--group-by','host,tags','--ignore-inode','.'],stage).find(x=>x.message_type==='summary');
      if(name==='capture-two'){assert.equal(result.files_unmodified,1);assert.equal(result.files_new,0);assert.ok(result.data_added < 4096);}
      if(name==='capture-three') assert.equal(result.files_changed,1);
      snapshot=result.snapshot_id;
    }
    const file=run(['ls',snapshot],dir).find(x=>x.type==='file' && x.path.endsWith('/fixture.jsonl'));
    const target=path.join(dir,'restore');run(['restore',snapshot,'--target',target,'--verify'],dir);
    assert.equal(await fs.readFile(path.join(target,file.path.replace(/^\//,'')),'utf8'),data.replace('true','null'));
  } finally { await fs.rm(dir,{recursive:true}); }
});
