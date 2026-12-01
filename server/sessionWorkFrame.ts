import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { CODEX_APP_CONFIG } from './config.js';
import type { WorkFrame, WorkFrameArtifact } from '../shared/workFrame.js';

export class WorkFrameError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}

interface FrameRecord { recordId: string; frame: WorkFrame }
interface FrameAlias { redirect: string }
export type WorkFrameScope = { profileId: string; sessionKey: string };
type Actor = { source: 'user' } | { source: 'agent'; recordId: string };

const emptyFrame = (): WorkFrame => ({ enabled: false, artifacts: [] });
export function workFrameScope(profileId: unknown, sessionKey: unknown): WorkFrameScope {
  if (typeof profileId !== 'string' || typeof sessionKey !== 'string' || !profileId.trim() || !sessionKey.trim()
      || profileId.length > 240 || sessionKey.length > 512 || /[\0\r\n]/.test(profileId + sessionKey)) {
    throw new WorkFrameError('יש לבחור פרופיל ושיחה תקינים.');
  }
  return { profileId: profileId.trim(), sessionKey: sessionKey.trim() };
}

function artifactText(value: unknown, limit: number, label: string) {
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) {
    throw new WorkFrameError(`${label} חייב להיות טקסט באורך עד ${limit} תווים.`);
  }
  return value.trim();
}

function artifactReference(value: unknown) {
  if (value === undefined || value === null) return null;
  const reference = artifactText(value, 2048, 'הקישור או הנתיב');
  if (!reference) return null;
  if (/[\r\n]/.test(reference)) throw new WorkFrameError('נדרש קישור או נתיב בשורה אחת.');
  if (/^https?:\/\//i.test(reference)) {
    let url: URL;
    try { url = new URL(reference); } catch { throw new WorkFrameError('הקישור אינו תקין.'); }
    if (url.username || url.password) throw new WorkFrameError('אין לשמור פרטי התחברות בקישור.');
  } else if ((/^[a-z][a-z\d+.-]*:/i.test(reference) && !/^[a-z]:[\\/]/i.test(reference)) || reference.startsWith('//')) {
    throw new WorkFrameError('אפשר לשמור קישור HTTP/HTTPS או נתיב לקובץ בפרויקט.');
  }
  return reference;
}

/** One durable document per conversation. UI and agent mutate it through the same owner. */
export function createWorkFrameStore(storageRoot: string) {
  const root = path.join(storageRoot, 'local', 'work-frames');
  const filename = (scope: WorkFrameScope) => path.join(root,
    createHash('sha256').update(JSON.stringify([scope.profileId, scope.sessionKey])).digest('hex') + '.json');
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.catch(() => undefined);
    return result;
  }
  async function load(scope: WorkFrameScope) {
    const visited = new Set<string>();
    let current = scope;
    while (!visited.has(current.sessionKey) && visited.size < 16) {
      visited.add(current.sessionKey);
      const file = filename(current);
      const raw = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (raw === null) return { file, record: null };
      const value = JSON.parse(raw) as FrameRecord | FrameAlias;
      if ('redirect' in value) { current = workFrameScope(scope.profileId, value.redirect); continue; }
      return { file, record: value };
    }
    throw new Error('Invalid work frame redirect');
  }
  async function write(file: string, value: FrameRecord | FrameAlias) {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, file);
    }
    finally { await fs.rm(temporary, { force: true }); }
  }
  function authorize(record: FrameRecord | null, actor: Actor) {
    if (actor.source === 'agent' && (!record?.frame.enabled || record.recordId !== actor.recordId)) {
      throw new WorkFrameError('מסגרת העבודה אינה פעילה בשיחה הזאת.', 403);
    }
  }
  return {
    async read(scope: WorkFrameScope, actor: Actor = { source: 'user' }): Promise<WorkFrame> {
      await tail;
      const { record } = await load(scope);
      authorize(record, actor);
      return record?.frame ?? emptyFrame();
    },
    async binding(scope: WorkFrameScope) {
      await tail;
      const { record } = await load(scope);
      return record?.frame.enabled ? record.recordId : null;
    },
    mutate(scope: WorkFrameScope, input: unknown, actor: Actor = { source: 'user' }): Promise<WorkFrame> {
      return serial(async () => {
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new WorkFrameError('עדכון לא תקין.');
        const change = input as Record<string, unknown>;
        const { file, record } = await load(scope);
        authorize(record, actor);
        const next = record ?? { recordId: randomUUID(), frame: emptyFrame() };
        const { frame } = next;
        if (change.action === 'configure') {
          if (actor.source !== 'user') throw new WorkFrameError('רק המשתמש יכול להפעיל או לכבות את המצב.', 403);
          if (typeof change.enabled !== 'boolean') throw new WorkFrameError('הגדרת הפעלה אינה תקינה.');
          if (frame.enabled === change.enabled) return frame;
          frame.enabled = change.enabled;
        } else if (change.action === 'upsert' || change.action === 'remove') {
          let previous: WorkFrameArtifact | undefined;
          if (change.id !== undefined || change.action === 'remove') {
            previous = frame.artifacts.find(item => item.id === change.id);
            if (!previous) throw new WorkFrameError('התוצר לא נמצא במסגרת הזאת.', 404);
            if (previous.revision !== change.expectedRevision) {
              throw new WorkFrameError('התוצר השתנה. יש לרענן לפני העדכון.', 409);
            }
          }
          if (change.action === 'remove') frame.artifacts = frame.artifacts.filter(item => item !== previous);
          else {
            const title = artifactText(change.title, 160, 'שם התוצר');
            if (!title) throw new WorkFrameError('נדרש שם לתוצר.');
            const summary = artifactText(change.summary ?? '', 8000, 'תיאור התוצר');
            const reference = artifactReference(change.reference);
            const sameContent = (item: WorkFrameArtifact) => item.title === title && item.summary === summary && item.reference === reference;
            if (previous ? sameContent(previous) : frame.artifacts.some(sameContent)) return frame;
            if (!previous && frame.artifacts.length >= 100) throw new WorkFrameError('אפשר לשמור עד 100 תוצרים בשיחה.', 409);
            const updated: WorkFrameArtifact = { id: previous?.id ?? randomUUID(), title, summary, reference,
              revision: (previous?.revision ?? 0) + 1, updatedAt: new Date().toISOString(), source: actor.source };
            frame.artifacts = [updated, ...frame.artifacts.filter(item => item !== previous)];
          }
        } else throw new WorkFrameError('פעולת מסגרת עבודה לא מוכרת.');
        await write(file, next);
        return frame;
      });
    },
    rebind(profileId: string, from: string, to: string) {
      if (!from || !to || from === to) return Promise.resolve();
      return serial(async () => {
        const source = await load(workFrameScope(profileId, from));
        if (!source.record) return;
        const destination = await load(workFrameScope(profileId, to));
        if (source.file === destination.file) return;
        if (destination.record && destination.record.recordId !== source.record.recordId) {
          throw new WorkFrameError('לשיחת היעד יש מסגרת עבודה משלה.', 409);
        }
        if (!destination.record) await write(destination.file, source.record);
        await write(source.file, { redirect: to });
      });
    },
    remove(scope: WorkFrameScope) {
      // Deleting an old alias must never delete the live conversation's frame.
      return serial(() => fs.rm(filename(scope), { force: true }));
    },
  };
}

export const workFrames = createWorkFrameStore(CODEX_APP_CONFIG.storageRoot);
