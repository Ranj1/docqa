import { useEffect, useId, useRef, useState } from 'react';
import type { Conversation } from '../api/types';

/**
 * "History" button that opens a list of your past conversations in this
 * workspace, newest first, each with its title and when it was last used.
 * A plain <select> hid this: people didn't see that it held their history.
 */
export function HistoryMenu({
  conversations,
  currentId,
  disabled,
  onOpen,
}: {
  conversations: Conversation[];
  currentId: string | null;
  disabled: boolean;
  onOpen: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const listId = useId();

  // Close on a click outside the menu, or on Escape.
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        toggle.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  return (
    <div className="history" ref={wrap}>
      <button
        ref={toggle}
        type="button"
        className="history__toggle"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((value) => !value)}
        disabled={disabled}
      >
        <ClockIcon />
        <span>History</span>
        <span className="history__count" aria-label={`${conversations.length} conversations`}>
          {conversations.length}
        </span>
        <ChevronIcon />
      </button>

      {open && (
        <div className="history__panel" id={listId}>
          <p className="history__label">Your conversations in this workspace</p>
          {conversations.length === 0 ? (
            <p className="history__empty">Nothing yet. Each new conversation you start will appear here.</p>
          ) : (
            <ul className="history__list">
              {conversations.map((conversation) => {
                const current = conversation.id === currentId;
                return (
                  <li key={conversation.id}>
                    <button
                      type="button"
                      className={`history__item${current ? ' history__item--current' : ''}`}
                      aria-current={current ? 'true' : undefined}
                      onClick={() => {
                        setOpen(false);
                        onOpen(conversation.id);
                      }}
                    >
                      <span className="history__title">{conversation.title ?? 'Untitled'}</span>
                      <span className="history__when">{whenUsed(conversation.updatedAt)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** "Today, 14:52", "Yesterday", "8 Dec", or "8 Dec 2025" for an older year. */
function whenUsed(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((dayStart(now) - dayStart(date)) / 86_400_000);
  if (days === 0) return `Today, ${date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
  if (days === 1) return 'Yesterday';
  return date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

function ClockIcon() {
  return (
    <svg className="history__icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M8 4.5V8l2.5 1.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg className="history__chevron" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
