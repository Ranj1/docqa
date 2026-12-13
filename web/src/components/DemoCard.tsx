import { useEffect, useMemo, useState } from 'react';

/**
 * A small live demo on the login page: a question is typed, the answer
 * streams in word by word, a note number appears, and the source passage
 * shows where the answer came from. It cycles through three examples
 * until the visitor picks one. The examples match the sample files in
 * api/samples, so the same questions work in the real app.
 */
const EXAMPLES = [
  {
    label: 'Refunds',
    question: 'How long do refunds take?',
    answer: 'Refunds go back to the original payment method and usually arrive within 5 to 7 working days.',
    file: 'payment-policy.txt',
    page: null,
    passage:
      'Refunds are possible within 14 days of payment for services that have not been used. Refunds are paid back to the original payment method and ',
    cited: 'usually arrive within 5 to 7 working days',
    after: '.',
  },
  {
    label: 'Hotel limit',
    question: 'What is the hotel limit per night in Pune?',
    answer: 'Up to Rs. 6,000 per night, including taxes. Pune is a Tier 1 city.',
    file: 'expense-policy-sample.pdf',
    page: 2,
    passage:
      'The company pays for hotel rooms up to these limits per night, including taxes. Tier 1 (Mumbai, Delhi NCR, Bengaluru, Chennai, Hyderabad, Pune): ',
    cited: 'Rs. 6,000',
    after: ' per night.',
  },
  {
    label: 'Vendor payments',
    question: 'On which days are vendors paid?',
    answer: 'Every Tuesday and Friday, if the invoice is fully approved by 5 pm on the working day before.',
    file: 'vendor-payment-procedure-sample.docx',
    page: null,
    passage: 'Payment runs happen ',
    cited: 'every Tuesday and Friday',
    after: '. An invoice is included if it is fully approved by 5 pm on the working day before the run.',
  },
] as const;

type Stage = 'question' | 'searching' | 'answer' | 'cited';

export function DemoCard() {
  const reduced = usePrefersReducedMotion();
  const [index, setIndex] = useState(0);
  const [replay, setReplay] = useState(0);
  const [stage, setStage] = useState<Stage>('question');
  const [chars, setChars] = useState(0);
  const [words, setWords] = useState(0);
  const [autoplay, setAutoplay] = useState(true);
  const [hovered, setHovered] = useState(false);
  const [flash, setFlash] = useState(0);

  const example = EXAMPLES[index % EXAMPLES.length]!;
  const answerWords = useMemo(() => example.answer.split(' '), [example]);

  // Play one example: type the question, search, stream the answer, show the source.
  useEffect(() => {
    if (reduced) {
      setChars(example.question.length);
      setWords(answerWords.length);
      setStage('cited');
      return;
    }
    let cancelled = false;
    const timers: number[] = [];
    const wait = (ms: number) => new Promise<void>((resolve) => timers.push(window.setTimeout(resolve, ms)));

    void (async () => {
      setStage('question');
      setChars(0);
      setWords(0);
      for (let i = 1; i <= example.question.length; i++) {
        await wait(28);
        if (cancelled) return;
        setChars(i);
      }
      setStage('searching');
      await wait(700);
      if (cancelled) return;
      setStage('answer');
      for (let i = 1; i <= answerWords.length; i++) {
        await wait(65);
        if (cancelled) return;
        setWords(i);
      }
      await wait(200);
      if (cancelled) return;
      setStage('cited');
    })();

    return () => {
      cancelled = true;
      timers.forEach(window.clearTimeout);
    };
  }, [example, answerWords, replay, reduced]);

  // Move on to the next example after a pause, unless the visitor is
  // reading (pointer over the card) or has picked an example.
  useEffect(() => {
    if (!autoplay || hovered || reduced || stage !== 'cited') return;
    const timer = window.setTimeout(() => setIndex((i) => (i + 1) % EXAMPLES.length), 5000);
    return () => window.clearTimeout(timer);
  }, [autoplay, hovered, reduced, stage]);

  function pick(i: number) {
    setAutoplay(false);
    setFlash(0);
    if (i === index) setReplay((n) => n + 1);
    else setIndex(i);
  }

  const answering = stage === 'answer' || stage === 'cited';

  return (
    <figure
      className="demo"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      aria-label="Example: DocQA answering a question from a document"
    >
      <div className="demo__bar">
        <span className="demo__label">Try an example</span>
        <div className="demo__chips" role="group" aria-label="Example questions">
          {EXAMPLES.map((item, i) => (
            <button key={item.label} type="button" className="demo__chip" aria-pressed={i === index} onClick={() => pick(i)}>
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <p className="demo__question">
        <span className="demo__q">Q.</span>
        <span>
          {example.question.slice(0, chars)}
          {stage === 'question' && <span className="caret" aria-hidden="true" />}
        </span>
      </p>

      <div className="demo__answer">
        {stage === 'searching' && <span className="demo__searching">Searching your documents…</span>}
        {answering && (
          <>
            {answerWords.slice(0, words).join(' ')}
            {stage === 'answer' && <span className="caret" aria-hidden="true" />}
            {stage === 'cited' && (
              <button
                type="button"
                className="cite-mark demo__mark"
                aria-label="Show where this came from"
                onClick={() => setFlash(Date.now())}
              >
                1
              </button>
            )}
          </>
        )}
      </div>

      <figcaption className={`demo__source${stage === 'cited' ? ' demo__source--shown' : ''}`}>
        <span className="demo__source-head">
          <span className="cite-mark cite-mark--static">1</span>
          <span className="demo__file">{example.file}</span>
          {example.page !== null && <span className="demo__page">page {example.page}</span>}
        </span>
        <span className="demo__passage">
          {example.passage}
          <mark key={flash} className={`demo__cited${flash ? ' demo__cited--flash' : ''}`}>
            {example.cited}
          </mark>
          {example.after}
        </span>
      </figcaption>
    </figure>
  );
}

function usePrefersReducedMotion(): boolean {
  const query = '(prefers-reduced-motion: reduce)';
  const [reduced, setReduced] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setReduced(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  return reduced;
}
