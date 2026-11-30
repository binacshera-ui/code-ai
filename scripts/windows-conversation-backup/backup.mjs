import fs from 'node:fs/promises';
import { createReadStream, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
export let SOURCE;
export let ROOT;
let PASSWORD;
const RESTIC = '/usr/local/bin/restic';

function fail(code) { throw new Error(code); }
export function configureBackup(value) {
  const s = value?.source;
  const simple = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
  const absolute = v => typeof v === 'string' && path.isAbsolute(v) && !v.includes('\0') && path.normalize(v) === v;
  if (!s || ![s.computer, s.user, s.alias, s.id].every(v => typeof v === 'string' && simple.test(v))
    || !absolute(s.config) || !absolute(value.root) || !absolute(value.passwordFile)
    || typeof s.root !== 'string' || !/^[A-Za-z]:\/[A-Za-z0-9_. /-]+$/.test(s.root)
    || s.root.split('/').some(part => part === '..' || part === '.' || part === '')) fail('INVALID_PRIVATE_CONFIG');
  SOURCE = Object.freeze({ computer:s.computer, user:s.user, root:s.root, alias:s.alias, config:s.config, id:s.id });
  ROOT = value.root;
  PASSWORD = value.passwordFile;
  return Object.freeze({ source:SOURCE, root:ROOT, passwordFile:PASSWORD });
}
export async function loadPrivateConfig(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail('PRIVATE_CONFIG_REQUIRED');
  let handle;
  try {
    for (let parent = path.dirname(file); ; parent = path.dirname(parent)) {
      const directory = await fs.lstat(parent);
      if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== 0 || (directory.mode & 0o022)) fail('PRIVATE_CONFIG_UNSAFE');
      if (parent === '/') break;
    }
    handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o077) !== 0 || stat.size > 16384) fail('PRIVATE_CONFIG_UNSAFE');
    return configureBackup(JSON.parse(await handle.readFile('utf8')));
  } catch (error) {
    if (error.message === 'INVALID_PRIVATE_CONFIG' || error.message === 'PRIVATE_CONFIG_UNSAFE') throw error;
    fail('PRIVATE_CONFIG_UNAVAILABLE');
  } finally { if (handle) await handle.close(); }
}
export function allowedPath(value) {
  return typeof value === 'string' && (
    /^(sessions|archived_sessions)\/(?:[0-9]{4}\/)?(?:[0-9]{2}\/){0,2}rollout-[A-Za-z0-9._-]+\.jsonl$/.test(value)
    || /^(history|session_index)\.jsonl$/.test(value)
  );
}
export function validateInventory(data) {
  if (data?.computer?.toUpperCase() !== SOURCE.computer || data.user !== SOURCE.user
    || data.root !== SOURCE.root) fail('SOURCE_IDENTITY_MISMATCH');
  if (!Array.isArray(data.files) || !data.files.length) fail('EMPTY_INVENTORY');
  const seen = new Set();
  for (const file of data.files) {
    if (!allowedPath(file.path) || seen.has(file.path)
      || !Number.isSafeInteger(file.bytes) || file.bytes < 0) fail('INVALID_INVENTORY');
    seen.add(file.path);
  }
  if (!data.files.some(f => /^(sessions|archived_sessions)\//.test(f.path))) fail('NO_CONVERSATIONS');
  return data;
}
const psPrelude = () => `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;`
  + `if($env:COMPUTERNAME -ne '${SOURCE.computer}' -or $env:USERNAME -ne '${SOURCE.user}'){exit 41};`;
const inventoryPs = () => psPrelude() + `$root='${SOURCE.root}';` + String.raw`
$items=@();
if((Get-Item -LiteralPath $root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){exit 42};
function Walk($dir){
  foreach($f in Get-ChildItem -LiteralPath $dir -Force -ErrorAction Stop){
    if($f.Attributes -band [IO.FileAttributes]::ReparsePoint){continue};
    if($f.PSIsContainer){Walk $f.FullName}
    elseif($f.Extension -eq '.jsonl'){
      $normal=$f.FullName.Replace([char]92,[char]47);while($normal.Contains('//')){$normal=$normal.Replace('//','/')};
      $script:items+=[pscustomobject]@{path=$normal.Substring($root.Length+1);bytes=$f.Length;mtime=$f.LastWriteTimeUtc.ToString('o')}
    }
  }
};
foreach($part in @('sessions','archived_sessions')){$p=Join-Path $root $part;if(Test-Path -LiteralPath $p){if((Get-Item $p -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){exit 42};Walk $p}};
foreach($name in @('history.jsonl','session_index.jsonl')){$p=Join-Path $root $name;if(Test-Path -LiteralPath $p){$f=Get-Item $p -Force;if($f.Attributes -band [IO.FileAttributes]::ReparsePoint){exit 42};$items+=[pscustomobject]@{path=$name;bytes=$f.Length;mtime=$f.LastWriteTimeUtc.ToString('o')}}};
[pscustomobject]@{computer=$env:COMPUTERNAME;user=$env:USERNAME;root=$root;files=@($items)}|ConvertTo-Json -Depth 5 -Compress
`;
function sshArgs(ps) {
  return ['-F', SOURCE.config, '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
    SOURCE.alias, 'powershell.exe -NoProfile -NonInteractive -EncodedCommand '
      + Buffer.from(ps, 'utf16le').toString('base64')];
}
export async function inventory() {
  let result;
  try { result = await exec('/usr/bin/ssh', sshArgs(inventoryPs()), { timeout: 60000, maxBuffer: 16 * 1024 * 1024 }); }
  catch { fail('SOURCE_OFFLINE_OR_INVENTORY_FAILED'); }
  try { return validateInventory(JSON.parse(result.stdout.replace(/^\uFEFF/, ''))); }
  catch (error) { if (/^[A-Z_]+$/.test(error.message)) throw error; fail('INVALID_INVENTORY_RESPONSE'); }
}
export async function download(relative, destination) {
  if (!allowedPath(relative)) fail('INVALID_DOWNLOAD_PATH');
  // Read a fixed prefix with FILE_SHARE_READ|WRITE. No writes or temporary files on Windows.
  const ps = psPrelude() + `$root='${SOURCE.root}';$relative='${relative}';` + String.raw`
$p=[IO.Path]::GetFullPath((Join-Path $root $relative));$scan=$p;
while($scan){$d=Get-Item -LiteralPath $scan -Force;if($d.Attributes -band [IO.FileAttributes]::ReparsePoint){exit 42};$scan=Split-Path -Parent $scan};
$s=[IO.File]::Open($p,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite);
try{
 $length=$s.Length;$out=[Console]::OpenStandardOutput();
 $header=[Text.Encoding]::UTF8.GetBytes((@{bytes=$length}|ConvertTo-Json -Compress)+[char]10);$out.Write($header,0,$header.Length);
 $buffer=New-Object byte[] 1048576;$left=$length;
 while($left -gt 0){$n=$s.Read($buffer,0,[int][Math]::Min($buffer.Length,$left));if($n -le 0){exit 43};$out.Write($buffer,0,$n);$left-=$n};$out.Flush()
}finally{$s.Dispose()}
`;
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const handle = await fs.open(destination, 'wx', 0o600);
  const child = spawn('/usr/bin/ssh', sshArgs(ps), { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.resume(); // Never log remote output: exceptions can embed input data.
  const completion = new Promise(resolve => {
    child.once('error', () => resolve(-1));
    child.once('close', code => resolve(code));
  });
  const timeout = setTimeout(() => child.kill('SIGTERM'), 600000);
  let header = Buffer.alloc(0), expected = null, bytes = 0;
  try {
    for await (const chunk of child.stdout) {
      let body = chunk;
      if (expected === null) {
        header = Buffer.concat([header, chunk]);
        const end = header.indexOf(10);
        if (end < 0) { if (header.length > 4096) fail('INVALID_STREAM_HEADER'); continue; }
        if (end > 4096) fail('INVALID_STREAM_HEADER');
        let data; try { data = JSON.parse(header.subarray(0, end).toString()); } catch { fail('INVALID_STREAM_HEADER'); }
        if (!Number.isSafeInteger(data.bytes) || data.bytes < 0) fail('INVALID_STREAM_LENGTH');
        expected = data.bytes; body = header.subarray(end + 1); header = null;
      }
      bytes += body.length;
      if (bytes > expected) fail('STREAM_LENGTH_MISMATCH');
      let offset = 0;
      while (offset < body.length) offset += (await handle.write(body, offset, body.length - offset)).bytesWritten;
    }
    if (await completion !== 0 || expected === null || bytes !== expected) fail('DOWNLOAD_INCOMPLETE');
    await handle.sync();
    return bytes;
  } finally { clearTimeout(timeout); child.kill('SIGTERM'); await handle.close(); }
}
// Reuse is safe only when the private cache is tied to the last successful
// immutable Restic receipt and its contents are verified before use.
export async function loadCaptureCache(root = ROOT) {
  try {
    const receipt = JSON.parse(await fs.readFile(path.join(root, 'last-success.json'), 'utf8'));
    const pointer = JSON.parse(await fs.readFile(path.join(root, 'capture-cache-current.json'), 'utf8'));
    if (receipt.status !== 'ok' || receipt.sourceId !== SOURCE.id || pointer.snapshotId !== receipt.snapshotId
      || !/^capture-cache-[a-f0-9]{8,64}$/.test(pointer.directory)) return null;
    const directory = path.join(root, pointer.directory);
    const state = await fs.lstat(directory);
    if (!state.isDirectory() || state.isSymbolicLink()) return null;
    const manifest = JSON.parse(await fs.readFile(path.join(directory, 'capture-manifest.json'), 'utf8'));
    if (manifest.sourceId !== SOURCE.id || !Array.isArray(manifest.files)) return null;
    const files = new Map();
    for (const entry of manifest.files) {
      if (!allowedPath(entry.path) || files.has(entry.path) || !Number.isSafeInteger(entry.bytes)
        || entry.bytes < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256)) return null;
      files.set(entry.path, entry);
    }
    return { directory, files };
  } catch { return null; }
}

export async function cloneVerifiedCacheFile(cache, relative, destination) {
  const entry = cache?.files.get(relative);
  if (!entry) return null;
  const source = path.join(cache.directory, relative);
  try {
    const state = await fs.lstat(source);
    if (!state.isFile() || state.isSymbolicLink() || state.size !== entry.bytes) return null;
    const proof = await inspectJsonl(source);
    if (proof.sha256 !== entry.sha256 || proof.bytes !== entry.bytes) return null;
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await fs.copyFile(source, destination, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE_FORCE);
    // Restic's unchanged-file check uses mtime; a reflink otherwise gets a new one.
    await fs.utimes(destination, state.atime, state.mtime);
    return { bytes: entry.bytes, sha256: entry.sha256, proof };
  } catch (error) {
    if (['EOPNOTSUPP', 'ENOTSUP', 'EXDEV', 'EINVAL', 'ENOENT'].includes(error.code) || error.message === 'INVALID_COMPLETE_JSONL_RECORD') {
      await fs.unlink(destination).catch(() => {});
      return null; // no safe reflink: capture this file completely
    }
    throw error;
  }
}

export async function downloadChanged(relative, destination, previous, spawnProcess = spawn, inspect = inspectJsonl) {
  if (!allowedPath(relative) || !Number.isSafeInteger(previous.bytes) || previous.bytes < 0
    || !/^[a-f0-9]{64}$/.test(previous.sha256)) fail('INVALID_DOWNLOAD_PATH');
  // One handle fixes the capture length. Hash the old prefix and full fixed
  // prefix remotely; send only the suffix if the old prefix is identical.
  const ps = psPrelude() + `$root='${SOURCE.root}';$relative='${relative}';$old=${previous.bytes};$oldHash='${previous.sha256}';` + String.raw`
$p=[IO.Path]::GetFullPath((Join-Path $root $relative));$scan=$p;
while($scan){$d=Get-Item -LiteralPath $scan -Force;if($d.Attributes -band [IO.FileAttributes]::ReparsePoint){exit 42};$scan=Split-Path -Parent $scan};
$s=[IO.File]::Open($p,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite);
try{
 $length=$s.Length;$buf=New-Object byte[] 1048576;
 function HashPrefix([long]$count){$h=[Security.Cryptography.SHA256]::Create();try{$s.Seek(0,[IO.SeekOrigin]::Begin)|Out-Null;$left=$count;while($left -gt 0){$n=$s.Read($buf,0,[int][Math]::Min($buf.Length,$left));if($n -le 0){exit 43};$null=$h.TransformBlock($buf,0,$n,$buf,0);$left-=$n};$null=$h.TransformFinalBlock($buf,0,0);return ([BitConverter]::ToString($h.Hash).Replace('-','').ToLowerInvariant())}finally{$h.Dispose()}};
 $same=($old -le $length) -and ((HashPrefix $old) -eq $oldHash);$fullHash=$null;if($same -and $old -eq $length){$fullHash=$oldHash}else{$fullHash=HashPrefix $length};$offset=0;if($same){$offset=$old};
 $out=[Console]::OpenStandardOutput();$header=[Text.Encoding]::UTF8.GetBytes((@{bytes=$length;offset=$offset;sha256=$fullHash}|ConvertTo-Json -Compress)+[char]10);$out.Write($header,0,$header.Length);
 $s.Seek($offset,[IO.SeekOrigin]::Begin)|Out-Null;$left=$length-$offset;while($left -gt 0){$n=$s.Read($buf,0,[int][Math]::Min($buf.Length,$left));if($n -le 0){exit 43};$out.Write($buf,0,$n);$left-=$n};$out.Flush()
}finally{$s.Dispose()}`;
  const child = spawnProcess('/usr/bin/ssh', sshArgs(ps), { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.resume();
  const completion = new Promise(resolve => { child.once('error', () => resolve(-1)); child.once('close', code => resolve(code)); });
  const timeout = setTimeout(() => child.kill('SIGTERM'), 600000);
  const handle = await fs.open(destination, 'r+');
  const priorMtimeMs = (await handle.stat()).mtimeMs;
  let header = Buffer.alloc(0), meta = null, received = 0;
  try {
    for await (const chunk of child.stdout) {
      let body = chunk;
      if (!meta) {
        header = Buffer.concat([header, chunk]); const end = header.indexOf(10);
        if (end < 0) { if (header.length > 4096) fail('INVALID_STREAM_HEADER'); continue; }
        if (end > 4096) fail('INVALID_STREAM_HEADER');
        try { meta = JSON.parse(header.subarray(0, end).toString()); } catch { fail('INVALID_STREAM_HEADER'); }
        if (!Number.isSafeInteger(meta.bytes) || meta.bytes < 0 || !Number.isSafeInteger(meta.offset)
          || ![0, previous.bytes].includes(meta.offset) || meta.offset > meta.bytes || !/^[a-f0-9]{64}$/.test(meta.sha256)) fail('INVALID_STREAM_HEADER');
        if (meta.offset === 0) await handle.truncate(0);
        body = header.subarray(end + 1); header = null;
      }
      if (received + body.length > meta.bytes - meta.offset) fail('STREAM_LENGTH_MISMATCH');
      let offset = 0;
      while (offset < body.length) offset += (await handle.write(body, offset, body.length - offset, meta.offset + received + offset)).bytesWritten;
      received += body.length;
    }
    if (await completion !== 0 || !meta || received !== meta.bytes - meta.offset) fail('DOWNLOAD_INCOMPLETE');
    if (meta.offset !== meta.bytes || received !== 0) await handle.truncate(meta.bytes);
    await handle.sync();
    // The prior private cache was parsed and hashed before the immutable CoW
    // clone. Reuse that proof only when the remote fixed prefix is identical
    // and no bytes were transferred; modified files still require a full check.
    const unchanged = meta.bytes === previous.bytes && meta.offset === previous.bytes && received === 0
      && meta.sha256 === previous.sha256 && previous.proof?.bytes === meta.bytes
      && previous.proof?.sha256 === meta.sha256;
    const proof = unchanged ? previous.proof : await inspect(destination);
    if (proof.bytes !== meta.bytes || proof.sha256 !== meta.sha256) fail('SOURCE_CHANGED_DURING_CAPTURE');
    if (meta.sha256 !== previous.sha256 || meta.bytes !== previous.bytes) {
      // Restic's metadata shortcut must never mistake a same-size rewrite for
      // an unchanged file, even when both captures occur in the same millisecond.
      const changedAt = new Date(Math.max(Date.now(), Math.floor(priorMtimeMs) + 1));
      await handle.utimes(changedAt, changedAt);
      await handle.sync();
    }
    return { proof, transferred: received };
  } finally { clearTimeout(timeout); child.kill('SIGTERM'); await handle.close(); }
}

export async function inspectJsonl(file) {
  const hash = crypto.createHash('sha256');
  let pending = Buffer.alloc(0), records = 0, bytes = 0, trailingPartialBytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk); bytes += chunk.length;
    pending = Buffer.concat([pending, chunk]);
    let start = 0, end;
    while ((end = pending.indexOf(10, start)) >= 0) {
      const line = pending.subarray(start, end).toString('utf8').replace(/^\uFEFF/, '').trim();
      if (line) { try { JSON.parse(line); } catch { fail('INVALID_COMPLETE_JSONL_RECORD'); } records++; }
      start = end + 1;
    }
    pending = pending.subarray(start);
    if (pending.length > 64 * 1024 * 1024) fail('JSONL_RECORD_TOO_LARGE');
  }
  if (pending.length) {
    try { JSON.parse(pending.toString('utf8').replace(/^\uFEFF/, '')); records++; }
    catch { trailingPartialBytes = pending.length; }
  }
  return { bytes, sha256: hash.digest('hex'), records, trailingPartialBytes };
}
async function jsonWrite(file, value) {
  const temp = file + '.new';
  const h = await fs.open(temp, 'w', 0o600);
  try { await h.writeFile(JSON.stringify(value, null, 2) + '\n'); await h.sync(); } finally { await h.close(); }
  await fs.rename(temp, file);
  const directory = await fs.open(path.dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}
export async function restic(args, cwd = ROOT) {
  try {
    const { stdout } = await exec(RESTIC, ['--json', '--repo', path.join(ROOT, 'repository'),
      '--password-file', PASSWORD, '--cache-dir', path.join(ROOT, 'cache'), ...args],
    { cwd, timeout: args[0] === 'backup' ? 110 * 60_000 : 600000, maxBuffer: 32 * 1024 * 1024, env: { PATH: process.env.PATH, LANG: 'C.UTF-8' } });
    return stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch { fail('RESTIC_' + args[0].toUpperCase().replace(/[^A-Z]/g, '') + '_FAILED'); }
}
async function freeSpaceGate() {
  const stat = await fs.statfs(ROOT);
  if (stat.bavail * stat.bsize < Math.max(100 * 1024 ** 3, stat.blocks * stat.bsize * .15)) fail('LOW_BACKUP_DISK_SPACE');
}
export async function verifyRestore(id) {
  if (!/^[a-f0-9]{8,64}$/.test(id)) fail('INVALID_SNAPSHOT_ID');
  const rows = await restic(['ls', id]);
  const manifests = rows.filter(x => x.type === 'file' && x.path?.endsWith('/capture-manifest.json'));
  if (manifests.length !== 1) fail('MANIFEST_NOT_UNIQUE');
  const snapshotDir = path.posix.dirname(manifests[0].path);
  if (snapshotDir.split('/').includes('..')) fail('INVALID_RESTORE_PATH');
  const target = await fs.mkdtemp(path.join(ROOT, 'restore-test-'));
  await fs.chmod(target, 0o700);
  await restic(['restore', id, '--target', target, '--verify']);
  const restored = path.join(target, snapshotDir.replace(/^\//, ''));
  const manifest = JSON.parse(await fs.readFile(path.join(restored, 'capture-manifest.json'), 'utf8'));
  if (manifest.sourceId !== SOURCE.id) fail('RESTORE_SOURCE_MISMATCH');
  for (const file of manifest.files) {
    if (!allowedPath(file.path)) fail('INVALID_RESTORE_MANIFEST');
    const proof = await inspectJsonl(path.join(restored, file.path));
    for (const key of ['sha256', 'bytes', 'records', 'trailingPartialBytes']) {
      if (proof[key] !== file[key]) fail('RESTORE_CONTENT_MISMATCH');
    }
  }
  const result = { verifiedAt: new Date().toISOString(), snapshotId: id, files: manifest.files.length,
    records: manifest.files.reduce((n, f) => n + f.records, 0), sourceId: SOURCE.id };
  await jsonWrite(path.join(ROOT, 'restore-verification.json'), result);
  // Only this successful, generated verification copy is removed. Repository is untouched.
  await fs.rm(target, { recursive: true });
  return result;
}
async function syncCaptureDirectories(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await syncCaptureDirectories(path.join(directory, entry.name));
  }
  const h = await fs.open(directory, 'r');
  try { await h.sync(); } finally { await h.close(); }
}
// Only generations created by this capture are eligible for cleanup.
export async function cleanupCaptureCaches(root, current, previous) {
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^capture-cache-[a-f0-9]{8,64}$/.test(entry.name)
      || entry.name === current || entry.name === previous) continue;
    const target = path.join(root, entry.name);
    try {
      const marker = JSON.parse(await fs.readFile(path.join(target, 'cache-generation.json'), 'utf8'));
      if (marker.sourceId !== SOURCE.id || 'capture-cache-' + marker.snapshotId !== entry.name) continue;
      await fs.rm(target, { recursive: true });
    } catch { /* retain any generation that cannot be confidently recognized */ }
  }
}
async function backup() {
  await freeSpaceGate();
  const listed = await inventory();
  const stage = await fs.mkdtemp(path.join(ROOT, 'capture-'));
  await fs.chmod(stage, 0o700);
  const files = [];
  const cache = await loadCaptureCache();
  let transferredBytes = 0;
  let reusedFiles = 0;
  try {
    for (const file of listed.files.sort((a, b) => a.path.localeCompare(b.path))) {
      const destination = path.join(stage, file.path);
      const previous = await cloneVerifiedCacheFile(cache, file.path, destination);
      let proof;
      if (previous) {
        const result = await downloadChanged(file.path, destination, previous);
        proof = result.proof; transferredBytes += result.transferred;
        if (result.transferred === 0) reusedFiles++;
      } else {
        transferredBytes += await download(file.path, destination);
        proof = await inspectJsonl(destination);
      }
      if (proof.bytes < file.bytes) fail('SOURCE_SHRANK_DURING_CAPTURE');
      if (!proof.records && /^(sessions|archived_sessions)\//.test(file.path)) fail('EMPTY_TRANSCRIPT');
      // Node's timestamp API has millisecond precision. Normalize before the
      // first snapshot so subsequent reflinks preserve the exact Restic mtime.
      const timestamp = await fs.stat(destination);
      await fs.utimes(destination, timestamp.atime, new Date(Math.floor(timestamp.mtimeMs)));
      const captured = await fs.open(destination, 'r');
      try { await captured.sync(); } finally { await captured.close(); }
      files.push({ path: file.path, ...proof });
    }
    const capturedAt = new Date().toISOString();
    await jsonWrite(path.join(stage, 'capture-manifest.json'), { version: 1, sourceId: SOURCE.id,
      sourceRoot: SOURCE.root, capturedAt, consistency: 'per-file-fixed-prefix; active unfinished final records retained', files });
    const result = await restic(['backup', '--host', SOURCE.id, '--tag', SOURCE.id,
      '--group-by', 'host,tags', '--ignore-inode', '.'], stage);
    const summary = result.find(x => x.message_type === 'summary');
    if (!summary?.snapshot_id) fail('NO_SNAPSHOT_ID');
    const receipt = { status: 'ok', sourceId: SOURCE.id, capturedAt, snapshotId: summary.snapshot_id,
      files: files.length, conversations: files.filter(x => /^(sessions|archived_sessions)\//.test(x.path)).length,
      bytes: files.reduce((n, f) => n + f.bytes, 0), records: files.reduce((n, f) => n + f.records, 0),
      transferredBytes, reusedFiles,
      partialFinalRecords: files.filter(f => f.trailingPartialBytes > 0).length };
    if (!/^[a-f0-9]{8,64}$/.test(summary.snapshot_id)) fail('INVALID_SNAPSHOT_ID');
    const cacheDirectory = `capture-cache-${summary.snapshot_id}`;
    await jsonWrite(path.join(stage, 'cache-generation.json'), { sourceId: SOURCE.id, snapshotId: summary.snapshot_id });
    await syncCaptureDirectories(stage);
    await fs.rename(stage, path.join(ROOT, cacheDirectory));
    const rootHandle = await fs.open(ROOT, 'r');
    try { await rootHandle.sync(); } finally { await rootHandle.close(); }
    await jsonWrite(path.join(ROOT, 'last-success.json'), receipt);
    await jsonWrite(path.join(ROOT, 'capture-cache-current.json'), { snapshotId: summary.snapshot_id, directory: cacheDirectory });
    await jsonWrite(path.join(ROOT, 'last-attempt.json'), receipt);
    await cleanupCaptureCaches(ROOT, cacheDirectory, cache ? path.basename(cache.directory) : null);
    // The immutable cache generation remains available for the next capture. Never prune snapshots here.
    return receipt;
  } catch (error) {
    // No completed snapshot: preserve this private capture for investigation/retry.
    throw error;
  }
}
async function main() {
  process.umask(0o077);
  await loadPrivateConfig(process.env.CODE_AI_WINDOWS_BACKUP_CONFIG);
  await fs.mkdir(ROOT, { recursive: true, mode: 0o700 });
  if (process.argv[2] === 'init') {
    await fs.mkdir(path.dirname(PASSWORD), { recursive: true, mode: 0o700 });
    const existingRepository = await fs.access(path.join(ROOT, 'repository/config')).then(() => true, () => false);
    if (existingRepository) {
      try { await fs.access(PASSWORD); } catch { fail('EXISTING_REPOSITORY_PASSWORD_MISSING'); }
    }
    try { await fs.writeFile(PASSWORD, crypto.randomBytes(48).toString('base64') + '\n', { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    await freeSpaceGate();
    if (!existingRepository) await restic(['init']);
    console.log(JSON.stringify({ status: 'initialized', sourceId: SOURCE.id }));
  } else if (process.argv[2] === 'verify') {
    const receipt = JSON.parse(await fs.readFile(path.join(ROOT, 'last-success.json'), 'utf8'));
    console.log(JSON.stringify(await verifyRestore(receipt.snapshotId)));
  } else if (process.argv[2] === 'backup') {
    console.log(JSON.stringify(await backup()));
  } else fail('EXPECTED_INIT_BACKUP_OR_VERIFY');
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(async error => {
    const code = /^[A-Z_]+$/.test(error.message) ? error.message : 'BACKUP_OPERATION_FAILED';
    const result = { status: 'failed', sourceId: SOURCE?.id ?? null, attemptedAt: new Date().toISOString(), code };
    try { await jsonWrite(path.join(ROOT, 'last-attempt.json'), result); } catch { /* log metadata only */ }
    console.error(JSON.stringify(result)); process.exitCode = 1;
  });
}
