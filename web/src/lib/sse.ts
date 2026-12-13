/**
 * Reads a Server-Sent Events response as it arrives.
 *
 * Why not the browser's built-in EventSource? It can only make GET requests
 * and can't send an Authorization header. Asking a question is a POST with
 * a JSON body and a token, so we read the stream ourselves with fetch.
 *
 * The bytes arrive in pieces that don't line up with events, so we keep a
 * buffer and cut out one complete event each time we see a blank line.
 */
export interface StreamEvent {
  event: string;
  data: unknown;
}

export async function* readEvents(response: Response): AsyncGenerator<StreamEvent> {
  if (!response.body) return;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';

  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;

    let end: number;
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);

      let event = 'message';
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        // lines starting with ":" are keep-alive comments: ignore them
      }
      if (dataLines.length) yield { event, data: JSON.parse(dataLines.join('\n')) };
    }
  }
}
