import { describe, expect, it } from 'vitest';
import { FakeChatModel } from '../src/ai/chat.js';
import { HashingEmbedder } from '../src/ai/embeddings.js';

const question = (text: string) => ({ system: 'Answer from the sources.', turns: [{ role: 'user' as const, text }] });

describe('fake models with a delay (load tests)', () => {
  it('the fake chat model waits before its first word, like a real model', async () => {
    const started = performance.now();
    let firstWordAt = 0;
    let answer = '';
    for await (const chunk of new FakeChatModel(300).stream(question('<source id="1" doc="a">\nRefunds take 5 days.\n</source>'))) {
      if (chunk.type === 'text') {
        firstWordAt ||= performance.now() - started;
        answer += chunk.text;
      }
    }
    expect(firstWordAt).toBeGreaterThanOrEqual(280);
    expect(answer).toBe('According to your documents: Refunds take 5 days. [1]');
  });

  it('stops waiting at once when the user stops the answer', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const started = performance.now();
    const chunks = [];
    for await (const chunk of new FakeChatModel(5_000).stream({ ...question('hi'), signal: controller.signal })) {
      chunks.push(chunk);
    }
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(chunks).toEqual([]);
  });

  it('the fake embedder waits too, and gives the same vector as without a delay', async () => {
    const started = performance.now();
    const slow = await new HashingEmbedder(768, 200).embedQuery('hotel limit in Pune');
    expect(performance.now() - started).toBeGreaterThanOrEqual(190);
    expect(slow).toEqual(await new HashingEmbedder().embedQuery('hotel limit in Pune'));
  });

  it('has no delay by default, so tests stay fast', async () => {
    const started = performance.now();
    await new HashingEmbedder().embedQuery('hello');
    for await (const _ of new FakeChatModel().stream(question('hello'))) {
      // read it all
    }
    expect(performance.now() - started).toBeLessThan(100);
  });
});
