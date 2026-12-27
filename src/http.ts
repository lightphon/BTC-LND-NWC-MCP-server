/**
 * Reading responses of servers that nobody vouches for.
 */

/**
 * The body as text, up to `maxChars`. Stops downloading there: a server that
 * never stops sending would otherwise use up all memory.
 */
export async function readText(
  res: Response,
  maxChars: number,
): Promise<{ text: string; truncated: boolean }> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of res.body ?? []) {
    text += decoder.decode(chunk, { stream: true });
    // Leaving the loop cancels the download
    if (text.length > maxChars) {
      return { text: text.slice(0, maxChars), truncated: true };
    }
  }
  return { text: text + decoder.decode(), truncated: false };
}
