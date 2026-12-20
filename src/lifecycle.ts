/**
 * Process-level plumbing for the stdio transport.
 */
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { RequestId } from "@modelcontextprotocol/sdk/types.js";

/**
 * stdout carries the MCP protocol: send everything that libraries print
 * there (e.g. relay NOTICEs logged with console.debug) to stderr instead.
 */
export function keepStdoutClean(): void {
  console.log = console.info = console.debug = console.error;
}

/**
 * Track the requests being answered on a transport. Call it BEFORE
 * connecting the server. The returned function resolves when none is left,
 * or after `maxWaitMs`.
 */
export function trackRequests(
  transport: Transport,
): (maxWaitMs: number) => Promise<void> {
  const open = new Set<RequestId>();
  let onIdle: (() => void) | undefined;
  const close = (id: RequestId): void => {
    open.delete(id);
    if (open.size === 0) onIdle?.();
  };

  transport.onmessage = (message) => {
    if ("method" in message && "id" in message) open.add(message.id);
    else if (
      "method" in message &&
      message.method === "notifications/cancelled"
    ) {
      // A cancelled request never gets a response.
      const id = (message.params as { requestId?: RequestId } | undefined)
        ?.requestId;
      if (id != null) close(id);
    }
  };
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    try {
      await send(message, options);
    } finally {
      if (!("method" in message) && message.id != null) close(message.id);
    }
  };

  return (maxWaitMs) =>
    new Promise((resolve) => {
      if (open.size === 0) return resolve();
      const timer = setTimeout(resolve, maxWaitMs);
      onIdle = () => {
        clearTimeout(timer);
        resolve();
      };
    });
}
