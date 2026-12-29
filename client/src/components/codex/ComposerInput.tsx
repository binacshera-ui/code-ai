import { useEffect, useState, type ClipboardEventHandler, type RefObject } from 'react';
import { Textarea } from '@/components/ui/textarea';

const preference = 'code-ai:composer-suggestions';
export function useSuggestionPreference() {
  const [enabled, setEnabled] = useState(() => typeof window !== 'undefined' && localStorage.getItem(preference) !== 'off');
  return { enabled, toggle() {
    localStorage.setItem(preference, enabled ? 'off' : 'on');
    setEnabled(!enabled);
  } };
}

type SuggestionRequest = (server: string, url: string, init: RequestInit) => Promise<{ suggestion: string | null }>;

export function ComposerInput({
  inputRef, serverId, profileId, sessionId, itemId, request, prompt, setPrompt, mobile, onSend, onPaste,
}: {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  serverId: string; profileId: string; sessionId: string | null; itemId: string | null;
  request: SuggestionRequest;
  prompt: string; setPrompt(value: string): void; mobile: boolean;
  onSend(): void; onPaste: ClipboardEventHandler<HTMLTextAreaElement>;
}) {
  const scope = sessionId && itemId ? JSON.stringify([serverId, profileId, sessionId, itemId]) : null;
  const [dismissed, dismiss] = useState<string | null>(null);
  const [result, setResult] = useState<{ scope: string; text: string } | null>(null);
  const eligible = scope && !prompt && scope !== dismissed ? scope : null;
  const suggestion = eligible && result?.scope === eligible ? result.text : '';

  useEffect(() => {
    if (!eligible) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void request(serverId, '/api/codex/composer-suggestion', {
        method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId, sessionId, itemId }),
      }).then(({ suggestion }) => {
        if (!controller.signal.aborted && suggestion) setResult({ scope: eligible, text: suggestion });
      }).catch(() => { /* An optional suggestion never blocks composing. */ });
    }, 350);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [eligible, request, serverId, profileId, sessionId, itemId]);

  function accept() {
    if (!suggestion) return;
    dismiss(scope);
    setPrompt(suggestion);
    inputRef.current?.focus();
  }

  return (
    <div className="relative min-w-0 flex-1">
      <Textarea
        ref={inputRef}
        dir="rtl"
        aria-label="הודעה חדשה"
        value={prompt}
        onChange={event => {
          // Mobile keyboards often insert a space without sending a keydown.
          const input = event.nativeEvent as InputEvent;
          if (mobile && suggestion && event.target.value === ' ' && !input.isComposing
              && (input.inputType === 'insertText' || input.inputType === 'insertReplacementText')) {
            accept();
            return;
          }
          if (scope) dismiss(scope);
          setPrompt(event.target.value);
        }}
        onPaste={onPaste}
        placeholder={suggestion || 'הודעה חדשה, בקשה או תזמון...'}
        className={'max-h-32 w-full resize-none border-0 bg-transparent px-2 py-3 text-right text-[15px] text-slate-800 shadow-none focus-visible:ring-0 '
          + (suggestion ? 'min-h-28 pb-8 placeholder:text-slate-500' : 'placeholder:text-slate-300')}
        rows={suggestion ? 3 : 1}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (suggestion && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
            if (event.key === 'Escape') { event.preventDefault(); dismiss(scope); return; }
            if (event.key === 'Tab' || (mobile && event.key === ' ')) {
              event.preventDefault();
              accept();
              return;
            }
          }
          if (event.key === 'Enter' && !event.shiftKey && !mobile) {
            event.preventDefault();
            onSend();
          }
        }}
      />
      {suggestion && <button type="button" onClick={accept} aria-label={'הכנס כטיוטה: ' + suggestion}
        className="absolute bottom-1 right-2 flex items-center gap-1.5 rounded-lg bg-sky-50 px-2 py-1 text-[11px] font-medium text-sky-800">
        <kbd dir="auto" className="rounded border border-sky-200 bg-white px-1">{mobile ? 'רווח' : 'Tab'}</kbd>
        להכנסה כטיוטה
      </button>}
    </div>
  );
}
