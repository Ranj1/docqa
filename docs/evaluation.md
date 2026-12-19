# Evaluation

How good are DocQA's answers? This page explains the evaluation set: the fixed questions that every change to search or prompts is measured against.

[Back to the README](../README.md)

## Run it

You need Postgres, RabbitMQ and SeaweedFS running, and the worker (it processes the sample documents the first time). The API server is not needed.

From the `api` folder:

| Command | What it runs |
| --- | --- |
| `npm run eval -- --label baseline` | Full run: search and answers |
| `npm run eval -- --search-only` | Search only: cheaper, no chat model calls |
| `npm run eval -- --only hotel-pune,grn` | Just these questions |

| Option | What it does |
| --- | --- |
| `--label <name>` | A name for this run, used in the saved file name |
| `--search-only` | Skip the answers; only check whether search finds the right source. Follow-ups still make one short rewrite call when `FOLLOWUP_REWRITE=model` |
| `--only <ids>` | Run only these question ids (comma-separated) |
| `--compare <file>` | Compare with this result file (default: the latest run of the same kind). Only the questions both runs have are compared, so adding a question doesn't move the numbers |
| `--delay <ms>` | Wait between questions. Default with Gemini: 4 s (1 s for search only), to stay inside the free tier's per-minute limit |

The eval doesn't use the question embedding cache, so every run makes the real calls and doesn't need Redis. A full run with Gemini takes about 7 minutes. It asks 56 questions (47, plus 9 that come first in follow-up and topic-change conversations), so it makes about 56 embedding calls and 65 chat calls: one per answer, plus one rewrite for each of the 9 questions that come after another. The first run also embeds the 33 chunks of the sample documents.

### Comparing search modes

Search can run as `hybrid` (the default: vector search and keyword search, merged), `vector` or `keyword`. A setting on the command line wins over `.env`, so one search-only run per mode compares them cheaply (no chat model calls):

```bash
SEARCH_MODE=vector  npm run eval -- --search-only --label vector
SEARCH_MODE=keyword npm run eval -- --search-only --label keyword
npm run eval -- --search-only --label hybrid
```

The same works for the follow-up rewrite (`FOLLOWUP_REWRITE=off`, `join` or `model`):

```bash
FOLLOWUP_REWRITE=off npm run eval -- --search-only --only followup-jaipur,followup-it-p2 --label no-rewrite
```

Reranking is off by default. To measure it:

```bash
RERANK=model npm run eval -- --label rerank
```

With reranking on, each question makes one more chat model call, so the eval waits 8 s between questions instead of 4. The report adds a line saying how many questions were reranked, how many fell back to search's order (the reranker failed or was too slow), how many had no chunk good enough, and how many tokens reranking used. A full run takes about 14 minutes.

### What reranking showed

One full run with `RERANK=model`, compared with the run just before it (the same settings, without reranking):

| | Without reranking | With reranking |
| --- | --- | --- |
| Right chunk first | 93% | 95% |
| Answers correct | 46 of 47 | 46 of 47 |
| Chunks sent to the answer model | 8 | 1 or 2 (1.15 on average) |
| Input tokens, whole run | 168,069 | 259,047 (38,482 answers + 220,565 reranking) |
| Time per question (average) | 4.1 s | 6.9 s |

- **The reranker is good at its job.** For every answerable question it scored (39), the chunk with the answer got 3 ("answers it"). It stopped 4 of the 6 unanswerable questions before the answer call, and it never wrongly stopped an answerable one.
- **But there was little left to fix.** Search already had the right chunk in the top 3 for every question, and the answer model already said "not found" correctly without help.
- **It costs more, not less.** The answer model now reads about 700 tokens per question instead of 3,600, but the reranker reads about 5,000 (12 chunks). When one model does both jobs, this can't pay off. It saves money only when the answer model costs more than about 1.7 times as much per token as the reranker (129,587 answer tokens saved against 220,565 reranking tokens spent).
- **It is slower.** There is one more model call before the answer starts. 3 of the 47 reranking calls took longer than 10 s, and those questions fell back to search's order.

So reranking stays off by default. In production, the usual choice is a **cross-encoder**: a small model trained only to score how well a chunk answers a question. It is much cheaper and faster than a chat model, so the trade-off is different.

The one failure, `grn`, is the answer model's, not search's: both runs sent it the chunk that says "goods receipt note (GRN)". Without reranking, the model gave the right answer but cited the wrong chunk. With reranking, it said it couldn't find it. With 46 of 47 correct, this question set is close to its limit, so a future change will need harder questions to show a gain.

The settings are saved with each run and shown in the report's second line, so a result file always says how it was made. When a follow-up was rewritten, the result file has a `searchQuestion`, and the FAILED list shows it as "searched for: ...". A bad rewrite is easy to spot there.

## How it works

- The documents in `api/samples/` are uploaded once into a workspace that belongs to a separate user, `eval-bot@example.com`. There is one workspace per embedding model, because vectors from different models can't be compared. A changed file is uploaded again.
- Each question runs in a new conversation, through the same code as the API (`prepareQuestion` and `streamAnswer`). Follow-up questions ask their `history` first, in the same conversation.
- If Gemini fails (usually the per-minute limit), the question is tried again after 15, 30 and 60 seconds.
- Each run is saved in `api/eval/results/` with every answer, source and score, so runs can be compared later. Each source also records where vector search and keyword search placed it (`vectorRank`, `keywordRank`), which shows which search found it.
- The report's first lines show the models and the size of the collection, for example "top 8 of 33 chunks (14 documents)". The same search is a much easier test on 15 chunks than on 10,000, so the size belongs next to the numbers.

## The questions

The 47 questions are in [`api/eval/questions.json`](../api/eval/questions.json). The 14 sample documents (33 chunks) are about one made-up company. They contain many similar numbers and phrases on purpose: several approval tables, two sets of P1 to P4 priorities, and a team directory full of 44xx extensions. Search has to pick the right one.

| Type | Count | What it tests |
| --- | --- | --- |
| `fact` | 24 | A fact from one document, often asked in different words ("register a guest" when the document says "visitors") |
| `exact` | 8 | Codes and numbers that look like many others ("extension 4460", "GL code 6105"), where keyword search should help |
| `followup` | 7 | A question that makes no sense on its own ("Who has to approve it?", "And for P2?") |
| `switch` | 2 | A new topic right after an unrelated question. Rewriting must not drag the old topic into the search: this is where "join" (which always adds the previous question) can go wrong |
| `not-found` | 6 | The documents don't answer it, though some come close (a referral bonus exists, a joining bonus doesn't). The right answer is "I couldn't find this" |

**Why this many documents.** The first version had 7 documents and 15 chunks, and scored 27 of 28. That looked good but taught little: search returns 8 chunks, so the model saw more than half of everything for every question, and search could hardly miss. A test that is almost always passed can't show whether a change helps. So the set was made bigger, with look-alike content and harder questions.

## How answers are scored

Plain checks, no AI judge: the same answers always get the same score, it costs nothing, and the report says exactly why a question failed.

| Measure | Meaning |
| --- | --- |
| top 1 / top 3 / top 8 | Share of questions where the chunk that holds the answer is the first result, in the first 3, in the first 8 |
| MRR | Mean reciprocal rank: 1.0 if the right chunk is always first, 0.5 if always second, 0 if never found |
| correct | Answerable: the answer has every key fact AND cites the chunk that holds the answer. Not-found: the answer says it couldn't find it |
| wrongly said "not found" | Answerable questions where the model gave up |

**The right chunk, not just the right file.** Each answerable question has an `evidence` phrase, copied exactly from the document next to the answer (for example `"extension 4460"`). A source counts as right only if it comes from the right file (and page, for PDFs) AND its text contains that phrase. The first version checked only the file, which was too generous: the vendor procedure has two chunks, and "4460" is only in the second, but the first one still counted as a hit.

A fact can be written in several ways (`"6,000"` or `"6000"`), so each fact in `questions.json` lists the spellings that count.

## Adding a question

Add an entry to `questions.json` with an `id`, `type`, `question` and, unless it's `not-found`, an `expected` block: the file name, the page (PDFs only), the `evidence` phrase and the facts. Pick an evidence phrase that appears only next to the answer, and keep it short: it must sit inside one chunk. The eval stops with an error if an answerable question has no evidence. Run the new question alone first with `--only <id>`, and read the answer in the saved result file to check the expected facts are fair.
