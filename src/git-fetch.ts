const TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * Git runs in the conversation's own Durable Object, not in the shell's
 * isolate, so an oversized clone could exhaust the conversation's memory.
 */
export const gitFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, {
    ...init,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let received = 0;
  const body = response.body?.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > MAX_RESPONSE_BYTES) {
          throw new Error(
            'Repository is over the 16 MiB download limit. Try --depth 1.',
          );
        }
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, response);
};
