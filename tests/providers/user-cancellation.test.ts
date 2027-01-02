import { test } from "node:test";
import assert from "node:assert/strict";
import { AnthropicAdapter } from "../../dist/providers/anthropic.js";
import { GeminiAdapter } from "../../dist/providers/gemini.js";
import { OllamaAdapter } from "../../dist/providers/ollama.js";
import { OpenAICompatibleAdapter } from "../../dist/providers/openai-compatible.js";
import { nextStreamChunk } from "../../dist/providers/retry.js";

type AdapterFactory = () => {
  generate(request: any): Promise<any>;
  stream(request: any): AsyncIterable<any>;
};

const factories: Array<[string, AdapterFactory]> = [
  [
    "openai-compatible",
    () =>
      new OpenAICompatibleAdapter({
        id: "test",
        baseUrl: "http://127.0.0.1:1",
        model: "m",
      }),
  ],
  [
    "anthropic",
    () =>
      new AnthropicAdapter({
        id: "test",
        baseUrl: "http://127.0.0.1:1",
        model: "m",
        apiKey: "key",
      }),
  ],
  [
    "gemini",
    () =>
      new GeminiAdapter({
        id: "test",
        baseUrl: "http://127.0.0.1:1",
        model: "m",
        apiKey: "key",
      }),
  ],
  [
    "ollama",
    () =>
      new OllamaAdapter({
        id: "test",
        baseUrl: "http://127.0.0.1:1",
        model: "m",
      }),
  ],
];

const request = {
  model: "m",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};

async function consume(stream: AsyncIterable<any>): Promise<void> {
  for await (const _event of stream) {
    // drain
  }
}

const realFetch = globalThis.fetch;

function abortingFetch(signal: AbortSignal): typeof fetch {
  return (async () => {
    if (signal.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    throw new DOMException("The operation was aborted.", "AbortError");
  }) as typeof fetch;
}

test("every adapter reports user abort while waiting for response headers as USER_CANCELLED", async () => {
  try {
    for (const [name, make] of factories) {
      for (const mode of ["generate", "stream"] as const) {
        const controller = new AbortController();
        globalThis.fetch = abortingFetch(controller.signal);
        const adapter = make();
        const promise =
          mode === "generate"
            ? adapter.generate({ ...request, signal: controller.signal })
            : consume(
                adapter.stream({ ...request, signal: controller.signal }),
              );
        setTimeout(() => controller.abort(), 10);
        await assert.rejects(
          () => promise,
          (error: Error) => /USER_CANCELLED/.test(error.message),
          `${name} ${mode}`,
        );
      }
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("every adapter reports user abort while reading a stream as USER_CANCELLED", async () => {
  try {
    for (const [name, make] of factories) {
      const controller = new AbortController();
      globalThis.fetch = (async () => {
        const body = new ReadableStream<Uint8Array>({
          start() {
            // Never emit; the abort signal must settle the read.
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch;
      const adapter = make();
      const promise = consume(
        adapter.stream({ ...request, signal: controller.signal }),
      );
      setTimeout(() => controller.abort(), 10);
      await assert.rejects(
        () => promise,
        (error: Error) => /USER_CANCELLED/.test(error.message),
        name,
      );
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("nextStreamChunk maps abort to USER_CANCELLED and keeps idle timeout distinct", async () => {
  const reader = {
    read: () => new Promise<never>(() => {}),
    cancel: async () => {},
  };
  const controller = new AbortController();
  const pending = nextStreamChunk(reader as any, 5000, controller.signal);
  controller.abort();
  await assert.rejects(
    () => pending,
    (error: Error) => error.message === "USER_CANCELLED",
  );

  await assert.rejects(
    () => nextStreamChunk(reader as any, 10),
    (error: Error) => error.message === "PROVIDER_STREAM_IDLE_TIMEOUT",
  );
});
