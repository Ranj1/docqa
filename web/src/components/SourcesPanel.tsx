import { useEffect, useRef, useState } from 'react';
import type { Source } from '../api/types';

function pages(source: Source) {
  if (source.pageStart === null) return null;
  return source.pageStart === source.pageEnd ? `p. ${source.pageStart}` : `pp. ${source.pageStart}–${source.pageEnd}`;
}

export function SourcesPanel({
  sources,
  cited,
  highlight,
}: {
  sources: Source[];
  cited: number[];
  highlight: { n: number; at: number } | null;
}) {
  const [open, setOpen] = useState<Set<number>>(new Set());
  const list = useRef<HTMLOListElement>(null);

  // When a note mark is clicked, scroll its card into view and flash it.
  useEffect(() => {
    if (!highlight) return;
    const card = list.current?.querySelector<HTMLElement>(`[data-n="${highlight.n}"]`);
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    card.classList.remove('note--flash');
    void card.offsetWidth; // restart the animation
    card.classList.add('note--flash');
    setOpen((set) => new Set(set).add(highlight.n));
  }, [highlight]);

  const citedFirst = [...sources].sort((a, b) => {
    const ia = cited.indexOf(a.n);
    const ib = cited.indexOf(b.n);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.n - b.n;
  });

  return (
    <aside className="panel margin" aria-label="Sources">
      <header className="panel__head">
        <h2>Margin</h2>
        <span className="count">{sources.length ? `${cited.length} of ${sources.length} cited` : '–'}</span>
      </header>

      {sources.length === 0 ? (
        <p className="empty">The passages behind an answer appear here, numbered like the notes in the text.</p>
      ) : (
        <ol className="notes" ref={list}>
          {citedFirst.map((source) => {
            const isCited = cited.includes(source.n);
            const expanded = open.has(source.n);
            return (
              <li key={source.n} data-n={source.n} className={`note${isCited ? '' : ' note--unused'}`}>
                <div className="note__head">
                  <span className="cite-mark cite-mark--static">{source.n}</span>
                  <span className="note__file" title={source.fileName}>
                    {source.fileName}
                  </span>
                  {pages(source) && <span className="note__pages">{pages(source)}</span>}
                </div>
                <p className={`note__text${expanded ? ' note__text--open' : ''}`}>{source.content}</p>
                <div className="note__foot">
                  <span title="Cosine similarity between the question and this passage (1 = same direction)">
                    {isCited ? 'cited' : 'searched, not cited'} · similarity {(1 - source.distance).toFixed(2)}
                  </span>
                  <button
                    className="link"
                    onClick={() =>
                      setOpen((set) => {
                        const next = new Set(set);
                        if (expanded) next.delete(source.n);
                        else next.add(source.n);
                        return next;
                      })
                    }
                  >
                    {expanded ? 'Less' : 'Full passage'}
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </aside>
  );
}
