import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api, apiFetch, ApiError } from '../api/client';
import type { Conversation, Message, Source } from '../api/types';
import { readEvents } from '../lib/sse';
import { Answer } from './Answer';
import { HistoryMenu } from './HistoryMenu';

interface Streaming {
  question: string;
  text: string;
  sources: Source[];
}

/** Which answer's sources the margin shows, and which note to flash. */
export interface Focus {
  sources: Source[];
  cited: number[];
  highlight: { n: number; at: number } | null;
}

export function ChatPanel({ workspaceId, onFocus }: { workspaceId: string; onFocus: (focus: Focus) => void }) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [streaming, setStreaming] = useState<Streaming | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  const base = `/workspaces/${workspaceId}/conversations`;
  // While the first answer of a new conversation streams, the list doesn't
  // have it yet, so fall back to the question being asked.
  const currentTitle =
    conversations.find((c) => c.id === currentId)?.title ?? (currentId ? (streaming?.question ?? null) : null);

  const loadConversations = useCallback(async () => {
    const res = await api<{ conversations: Conversation[] }>(base);
    setConversations(res.conversations);
    return res.conversations;
  }, [base]);

  const focusMessage = useCallback(
    (message: Message | undefined, n: number | null = null) => {
      onFocus({
        sources: message?.sources ?? [],
        cited: message?.citations ?? [],
        highlight: n === null ? null : { n, at: Date.now() },
      });
    },
    [onFocus],
  );

  const openConversation = useCallback(
    async (id: string | null) => {
      setCurrentId(id);
      setError(null);
      if (!id) {
        setMessages([]);
        focusMessage(undefined);
        return;
      }
      const res = await api<{ messages: Message[] }>(`${base}/${id}/messages`);
      setMessages(res.messages);
      focusMessage(res.messages.filter((m) => m.role === 'assistant').at(-1));
    },
    [base, focusMessage],
  );

  // Open the most recent conversation when the page loads.
  useEffect(() => {
    loadConversations()
      .then((list) => openConversation(list[0]?.id ?? null))
      .catch((err: Error) => setError(err.message));
  }, [loadConversations, openConversation]);

  // Keep the newest text in view while the answer streams in.
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [messages, streaming?.text]);

  async function send() {
    const question = draft.trim();
    if (!question || streaming) return;
    setDraft('');
    setError(null);

    let conversationId = currentId;
    try {
      if (!conversationId) {
        const { conversation } = await api<{ conversation: Conversation }>(base, { method: 'POST' });
        conversationId = conversation.id;
        setCurrentId(conversation.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start a conversation.');
      return;
    }

    const local: Message = {
      id: `local-${Date.now()}`,
      role: 'user',
      content: question,
      status: 'complete',
      sources: [],
      citations: [],
      createdAt: new Date().toISOString(),
    };
    setMessages((list) => [...list, local]);
    setStreaming({ question, text: '', sources: [] });

    const abort = new AbortController();
    controller.current = abort;
    let text = '';
    let sources: Source[] = [];

    try {
      const res = await apiFetch(`${base}/${conversationId}/messages`, {
        method: 'POST',
        json: { content: question },
        signal: abort.signal,
      });
      for await (const { event, data } of readEvents(res)) {
        if (event === 'sources') {
          sources = data as Source[];
          setStreaming((s) => s && { ...s, sources });
          onFocus({ sources, cited: [], highlight: null });
        } else if (event === 'token') {
          text += (data as { text: string }).text;
          setStreaming((s) => s && { ...s, text });
        } else if (event === 'done') {
          const saved = (data as { message: Message }).message;
          setMessages((list) => [...list, saved]);
          focusMessage(saved);
        } else if (event === 'error') {
          setMessages((list) => [...list, { ...local, id: `err-${Date.now()}`, role: 'assistant', content: text, status: 'error', sources }]);
          setError((data as { message: string }).message);
        }
      }
    } catch (err) {
      if (abort.signal.aborted) {
        setMessages((list) => [...list, { ...local, id: `stop-${Date.now()}`, role: 'assistant', content: text, status: 'stopped', sources }]);
      } else if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        // Refused before anything was saved (too many questions, invalid
        // input): take the question back out and put it back in the box,
        // so it can be sent again.
        setMessages((list) => list.filter((m) => m.id !== local.id));
        setDraft(question);
        setError(err.message);
      } else {
        setError(err instanceof ApiError || err instanceof Error ? err.message : 'Something went wrong.');
      }
    } finally {
      controller.current = null;
      setStreaming(null);
      void loadConversations();
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends; Shift+Enter makes a new line.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  return (
    <section className="panel reading" aria-label="Conversation">
      <header className="panel__head reading__head">
        <HistoryMenu
          conversations={conversations}
          currentId={currentId}
          disabled={Boolean(streaming)}
          onOpen={(id) => void openConversation(id)}
        />
        <h2 className="reading__title">
          {currentTitle ?? <span className="reading__title--new">New conversation</span>}
        </h2>
        <button
          className="button button--quiet button--small reading__new"
          onClick={() => void openConversation(null)}
          disabled={Boolean(streaming) || currentId === null}
        >
          <span aria-hidden="true">+</span> New conversation
        </button>
      </header>

      <div className="transcript" ref={scroller}>
        {messages.length === 0 && !streaming && (
          <div className="transcript__empty">
            <p className="eyebrow">Ask anything</p>
            <p>Questions are answered only from the documents in this workspace. Every claim carries a note number you can check in the margin.</p>
          </div>
        )}

        {messages.map((message) =>
          message.role === 'user' ? (
            <div key={message.id} className="question">
              <span className="question__mark">Q.</span>
              <p>{message.content}</p>
            </div>
          ) : (
            <article key={message.id} className={`reply reply--${message.status}`} onClick={() => focusMessage(message)}>
              <Answer text={message.content} cited={message.citations} onCite={(n) => focusMessage(message, n)} />
              {message.status === 'stopped' && <p className="reply__note">Stopped before the end.</p>}
              {message.status === 'error' && <p className="reply__note">This answer couldn't be finished.</p>}
            </article>
          ),
        )}

        {streaming && (
          <article className="reply reply--live" aria-live="polite">
            {streaming.text ? (
              <Answer text={streaming.text} streaming />
            ) : (
              <p className="reply__thinking">
                {streaming.sources.length ? `Reading ${streaming.sources.length} passages…` : 'Searching the library…'}
              </p>
            )}
          </article>
        )}
      </div>

      {error && (
        <p className="form-error reading__error" role="alert">
          {error}
        </p>
      )}

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Ask a question about your documents…"
          rows={2}
          maxLength={2000}
          aria-label="Your question"
        />
        {streaming ? (
          <button type="button" className="button button--quiet" onClick={() => controller.current?.abort()}>
            Stop
          </button>
        ) : (
          <button className="button button--primary" disabled={!draft.trim()}>
            Ask
          </button>
        )}
      </form>
    </section>
  );
}
