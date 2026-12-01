#!/usr/bin/env node
import { readFile } from 'node:fs/promises';

try {
  const [, , file, action, flag, value] = process.argv;
  if (!file || !['list', 'upsert', 'remove'].includes(action)) throw new Error('Use <context> list|upsert|remove [--json JSON | --file PATH]');
  const { endpoint, token } = JSON.parse(await readFile(file, 'utf8'));
  if (!/^http:\/\/127\.0\.0\.1:\d+\/api\/codex\/work-frame-control$/.test(endpoint) || typeof token !== 'string') {
    throw new Error('Invalid local work-frame capability');
  }
  if (action !== 'list' && (!['--json', '--file'].includes(flag) || !value)) throw new Error('Provide --json JSON or --file PATH');
  const input = action === 'list' ? {} : JSON.parse(flag === '--file' ? await readFile(value, 'utf8') : value);
  const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...input, action }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `Work frame operation failed (${response.status})`);
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  process.stderr.write(`Work frame: ${error.message}\n`);
  process.exitCode = 1;
}
