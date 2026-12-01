import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { CODEX_APP_CONFIG } from './config.js';
import { resolveCodexRuntimeProgram } from './codexRuntimePrograms.mjs';
import { WorkFrameError, workFrameScope, workFrames, type WorkFrameScope } from './sessionWorkFrame.js';

const lifetimeMs = 7 * 24 * 60 * 60 * 1000;
type Grant = WorkFrameScope & { recordId: string; expiresAt: number };

export function workFrameGrants(secret: string, now = Date.now) {
  const sign = (payload: string) => createHmac('sha256', secret).update('code-ai/work-frame/v1:').update(payload).digest('base64url');
  return {
    issue(scope: WorkFrameScope, recordId: string) {
      if (!secret) throw new Error('Work frame capability signing is unavailable');
      const payload = Buffer.from(JSON.stringify({ ...scope, recordId, expiresAt: now() + lifetimeMs })).toString('base64url');
      return `${payload}.${sign(payload)}`;
    },
    verify(token: string): Grant {
      const invalid = () => new WorkFrameError('נדרשת הרשאת מסגרת עבודה תקינה לשיחה.', 403);
      const match = /^([\w-]{1,4096})\.([\w-]{43})$/.exec(token);
      if (!secret || !match || !timingSafeEqual(Buffer.from(match[2]), Buffer.from(sign(match[1])))) throw invalid();
      const claims = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')) as Grant;
      if (claims.expiresAt <= now()) throw invalid();
      return claims;
    },
  };
}

const grants = workFrameGrants(CODEX_APP_CONFIG.sessionSecret);

const shellLiteral = (text: string) => process.platform === 'win32'
  ? `'${text.replace(/'/g, "''")}'`
  : `'${text.replace(/'/g, "'\\''")}'`;

export async function buildWorkFramePrompt(scope: WorkFrameScope, executionProfileId: string) {
  const recordId = await workFrames.binding(scope);
  if (!recordId) return null;
  const profile = CODEX_APP_CONFIG.profiles.find(item => item.id === executionProfileId);
  if (!profile) throw new Error('Work frame execution profile not found');
  const commandPath = resolveCodexRuntimeProgram('workFrame', { sourceRoot: CODEX_APP_CONFIG.appRoot });
  const skillPath = path.join(path.dirname(commandPath), 'skills/code-ai-work-frame/SKILL.md');
  // Keep the prompt stable and never include the grant or the artifact list in it.
  const directory = path.join(profile.codexHome, 'code-ai-work-frames');
  const owner = await fs.stat(profile.codexHome);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error('Invalid work frame capability directory');
  if (process.getuid?.() === 0) await fs.chown(directory, owner.uid, owner.gid);
  if (process.platform !== 'win32') await fs.chmod(directory, 0o700);
  const context = path.join(directory, `${recordId}.json`);
  const temporary = `${context}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ token: grants.issue(scope, recordId),
      endpoint: `http://127.0.0.1:${process.env.PORT || 4000}/api/codex/work-frame-control` }), { mode: 0o600, flag: 'wx' });
    if (process.getuid?.() === 0) await fs.chown(temporary, owner.uid, owner.gid);
    await fs.rename(temporary, context);
  } finally { await fs.rm(temporary, { force: true }); }
  const command = ['node', shellLiteral(commandPath), shellLiteral(context)].join(' ');
  const instructions = (await fs.readFile(skillPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return fs.readFile(path.resolve(path.dirname(commandPath), '../skills/code-ai-work-frame/SKILL.md'), 'utf8');
  })).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
  return `${instructions}\n\nWork-frame command for this conversation: ${command}\nAppend list, upsert or remove and the arguments described in the skill. Do not print or inspect the capability file.`;
}

export async function controlWorkFrame(token: string, input: unknown) {
  const grant = grants.verify(token);
  const scope = workFrameScope(grant.profileId, grant.sessionKey);
  const actor = { source: 'agent', recordId: grant.recordId } as const;
  if (input && typeof input === 'object' && 'action' in input && input.action === 'list') {
    return { frame: await workFrames.read(scope, actor) };
  }
  return { frame: await workFrames.mutate(scope, input, actor) };
}
