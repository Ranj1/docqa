import type { ReactNode } from 'react';

/**
 * Shows an answer with a little formatting (paragraphs, bullet lists, bold)
 * and turns citations like [2] or [1, 3] into clickable note marks.
 * React escapes all text, so a model answer can never inject HTML.
 */
export function Answer({
  text,
  cited,
  onCite,
  streaming = false,
}: {
  text: string;
  cited?: number[];
  onCite?: (n: number) => void;
  streaming?: boolean;
}) {
  const blocks = text.split(/\n{2,}/).filter((block) => block.trim());
  return (
    <div className="answer">
      {blocks.map((block, i) => (
        <Block key={i} text={block} cited={cited} onCite={onCite} />
      ))}
      {streaming && <span className="caret" aria-hidden="true" />}
    </div>
  );
}

function Block({ text, cited, onCite }: { text: string; cited?: number[]; onCite?: (n: number) => void }) {
  const lines = text.split('\n').filter((line) => line.trim());
  const inline = (line: string) => renderInline(line, cited, onCite);

  if (lines.every((line) => /^\s*[-*•]\s+/.test(line))) {
    return (
      <ul>
        {lines.map((line, i) => (
          <li key={i}>{inline(line.replace(/^\s*[-*•]\s+/, ''))}</li>
        ))}
      </ul>
    );
  }
  if (lines.every((line) => /^\s*\d+[.)]\s+/.test(line))) {
    return (
      <ol>
        {lines.map((line, i) => (
          <li key={i}>{inline(line.replace(/^\s*\d+[.)]\s+/, ''))}</li>
        ))}
      </ol>
    );
  }
  if (lines.length === 1 && /^#{1,4}\s/.test(lines[0]!)) {
    return <h4>{inline(lines[0]!.replace(/^#{1,4}\s+/, ''))}</h4>;
  }
  return (
    <p>
      {lines.map((line, i) => (
        <span key={i}>
          {i > 0 && <br />}
          {inline(line)}
        </span>
      ))}
    </p>
  );
}

function renderInline(text: string, cited?: number[], onCite?: (n: number) => void): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|\[\d+(?:\s*,\s*\d+)*\])/g).map((part, i) => {
    if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={i}>{part.slice(2, -2)}</strong>;
    const citation = /^\[(\d+(?:\s*,\s*\d+)*)\]$/.exec(part);
    if (citation) {
      return (
        <sup key={i} className="cites">
          {citation[1]!.split(',').map((raw) => {
            const n = Number(raw.trim());
            const known = !cited || cited.includes(n);
            return (
              <button
                key={n}
                type="button"
                className={`cite-mark${known ? '' : ' cite-mark--unknown'}`}
                onClick={(event) => {
                  // The whole answer is clickable too (it shows that answer's
                  // sources). Stop the click here so that doesn't undo the flash.
                  event.stopPropagation();
                  onCite?.(n);
                }}
                aria-label={`Show source ${n}`}
              >
                {n}
              </button>
            );
          })}
        </sup>
      );
    }
    return part;
  });
}
