// Cancellation exists before a provider has a child/turn. Read-only preparation
// may finish late; cancellation must prevent that continuation from submitting.
const preparations = new Map();

export function beginAgentRunPreparation(runId, cancelledError) {
  if (preparations.has(runId)) throw new Error('Agent run already has an owner');
  const controller = new AbortController();
  const check = () => { if (controller.signal.aborted) throw cancelledError(); };
  const preparation = {
    signal: controller.signal,
    check,
    cancel() { controller.abort(); },
    async wait(operation, discardLate) {
      check();
      const pending = Promise.resolve().then(() => { check(); return operation(); });
      let onAbort;
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(cancelledError());
        controller.signal.addEventListener('abort', onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
      });
      try {
        const value = await Promise.race([pending, aborted]);
        check();
        return value;
      } catch (error) {
        if (controller.signal.aborted && discardLate) {
          void pending.then(value => discardLate(value)).catch(() => {});
        }
        throw error;
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
      }
    },
    release() { if (preparations.get(runId) === preparation) preparations.delete(runId); },
  };
  preparations.set(runId, preparation);
  return preparation;
}

export function agentRunPreparation(runId) { return preparations.get(runId); }

export function cancelAgentRunPreparation(runId) {
  const preparation = preparations.get(runId);
  if (!preparation) return false;
  preparation.cancel();
  return true;
}
