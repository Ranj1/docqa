import type { Response } from 'express';

/**
 * Server-Sent Events: one long HTTP response that the server keeps writing to.
 * Each event looks like:
 *
 *   event: token
 *   data: {"text":"Invoices are"}
 *   (blank line)
 *
 * It's plain HTTP, so it passes through proxies and load balancers, and the
 * browser can read it as it arrives. Data only flows server -> client, which
 * is all a streamed answer needs (WebSockets would be two-way).
 */
export function openEventStream(res: Response) {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Tells nginx-style proxies not to buffer the stream.
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  // A comment line every 15 s keeps proxies from closing a quiet connection
  // while the model is thinking.
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15_000);

  return {
    send(event: string, data: unknown) {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close() {
      clearInterval(keepAlive);
      if (!res.writableEnded) res.end();
    },
  };
}
