import type { Response } from 'express';

/**
 * Server-sent events, written directly to the Express response.
 *
 * **Why not Nest's `@Sse()` decorator.** It maps an RxJS Observable onto an SSE
 * response, which is a good fit when the stream is a broadcast a client subscribes
 * to. This is not that: asking a question is a write — it appends two rows and
 * spends money — so it has to be a POST with a body, and `@Sse()` is built around
 * GET. Writing the frames here also keeps the error path honest, which matters
 * more than the convenience (see `sendError`).
 */

export const SSE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  // A proxy that caches this would serve one user's answer to another, and a
  // proxy that buffers it would defeat the entire point of streaming.
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  // nginx honours this and stops buffering the response. Without it a default
  // nginx in front of the API accumulates the whole answer and releases it at
  // once — the feature still "works" and the streaming is entirely gone, which is
  // the kind of regression that only shows up after deployment.
  'X-Accel-Buffering': 'no',
};

export type SseEventName = 'delta' | 'done' | 'error';

/**
 * Writes one SSE frame.
 *
 * Each `data:` line is JSON, including for deltas where the payload is just text.
 * Raw text would be cheaper but is wrong: SSE is newline-delimited, so a delta
 * containing a newline — which markdown answers do constantly — would be parsed
 * by the client as two separate events. JSON-encoding removes the newline, and
 * the client's `JSON.parse` is the same call it already makes for the other
 * event types.
 */
export function sendEvent(
  res: Response,
  event: SseEventName,
  data: unknown,
): void {
  // A client that has hung up leaves the socket writable-but-destroyed for a
  // moment; writing then raises ERR_STREAM_DESTROYED, which would surface as an
  // unhandled rejection rather than as the disconnect it actually is.
  if (res.writableEnded || res.destroyed) {
    return;
  }

  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  // `compression` is applied globally and buffers until its internal threshold is
  // reached, which for a stream of short deltas means "until the answer is
  // finished". `setupCompression` excludes event streams for exactly this reason,
  // so this flush is belt-and-braces for any other middleware in the chain that
  // implements it. Typed loosely because `flush` is added by middleware and is
  // not part of Express's own Response.
  const flushable = res as Response & { flush?: () => void };
  if (typeof flushable.flush === 'function') {
    flushable.flush();
  }
}

/**
 * Reports a failure that happened after the response started.
 *
 * This is the case the global `AllExceptionsFilter` cannot handle, and the reason
 * the ask endpoint catches its own errors instead of letting them propagate. By
 * the time the model is streaming, `200 OK` and the SSE content type have already
 * been flushed to the client — the status code is spent. The filter would try to
 * `res.status(503).json(...)`, which at best is ignored and at worst throws
 * ERR_HTTP_HEADERS_SENT, and the client would be left holding a stream that simply
 * stops with no explanation, indistinguishable from a network drop.
 *
 * So the error is delivered *inside* the stream, in the same shape as the JSON
 * error envelope the rest of the API uses, and the client is expected to treat an
 * `error` event as terminal.
 */
export function sendError(
  res: Response,
  statusCode: number,
  message: string,
): void {
  sendEvent(res, 'error', { statusCode, message, error: nameFor(statusCode) });
}

function nameFor(statusCode: number): string {
  switch (statusCode) {
    case 400:
      return 'Bad Request';
    case 404:
      return 'Not Found';
    case 409:
      return 'Conflict';
    case 429:
      return 'Too Many Requests';
    case 503:
      return 'Service Unavailable';
    default:
      return 'Internal Server Error';
  }
}
