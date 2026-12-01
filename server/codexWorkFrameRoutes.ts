import { Router, type RequestHandler } from 'express';
import { WorkFrameError, workFrameScope, workFrames } from './sessionWorkFrame.js';
import { controlWorkFrame } from './codexWorkFrameRuntime.js';

const handler = (action: RequestHandler): RequestHandler => async (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try { await action(req, res, next); }
  catch (error) {
    if (error instanceof WorkFrameError) res.status(error.statusCode).json({ error: error.message });
    else {
      console.error('[work-frame] Operation failed:', error instanceof Error ? error.name : 'unknown');
      res.status(500).json({ error: 'לא ניתן לגשת למסגרת העבודה כרגע.' });
    }
  }
};

export function createWorkFrameRouter(requireAccess: RequestHandler, findProfile: (id: string) => unknown,
  resolveSession: (key: string) => Promise<string | null>, store = workFrames) {
  const router = Router();
  const scope = async (input: Record<string, unknown> | undefined) => {
    const original = workFrameScope(input?.profileId, input?.sessionKey);
    if (!findProfile(original.profileId)) throw new WorkFrameError('הפרופיל שנבחר לא נמצא.', 404);
    const canonical = await resolveSession(original.sessionKey);
    if (canonical && canonical !== original.sessionKey) {
      await store.rebind(original.profileId, original.sessionKey, canonical);
      return workFrameScope(original.profileId, canonical);
    }
    return original;
  };
  router.get('/session-work-frame', requireAccess, handler(async (req, res) => {
    res.json({ frame: await store.read(await scope(req.query)) });
  }));
  router.post('/session-work-frame', requireAccess, handler(async (req, res) => {
    res.json({ frame: await store.mutate(await scope(req.body), req.body?.mutation) });
  }));
  return router;
}

export function createWorkFrameControlHandler(control = controlWorkFrame): RequestHandler {
  return handler(async (req, res) => {
    const token = req.headers.authorization?.match(/^Bearer ([\w.\-]+)$/)?.[1];
    if (!token || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '')) {
      throw new WorkFrameError('נדרשת הרשאת כלי מקומית.', 403);
    }
    res.json(await control(token, req.body));
  });
}
