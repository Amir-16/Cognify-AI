/** One parsed Server-Sent Event: `event: x` + `data: y`. */
export interface RawSseEvent {
  event: string;
  data: string;
}

/**
 * Turns a byte stream into SSE events. Network chunks can split an event anywhere (even
 * inside a UTF-8 character), so we decode in streaming mode and only emit complete blocks
 * (those ending in a blank line). Comment lines (": ping") are ignored.
 */
export async function* parseSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<RawSseEvent> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    // Normalise on the whole buffer: a "\r\n" may be split across two network chunks.
    buffer = (buffer + decoder.decode(chunk, { stream: true })).replace(/\r\n/g, '\n');
    let end = buffer.indexOf('\n\n');
    while (end !== -1) {
      const parsed = parseBlock(buffer.slice(0, end));
      buffer = buffer.slice(end + 2);
      if (parsed) yield parsed;
      end = buffer.indexOf('\n\n');
    }
  }
  // A trailing block without the final blank line was cut off: drop it rather than guess.
}

function parseBlock(block: string): RawSseEvent | null {
  let event = 'message';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  return data.length === 0 ? null : { event, data: data.join('\n') };
}
