import type { ContentPart, Message } from "../types.js";

/**
 * Providers overwhelmingly accept media only in user messages, not in tool
 * messages. Tool images move to a user message after the contiguous tool
 * results, leaving the session's tool message untouched. Request-scoped: the
 * same canonical history always produces the same provider-bound sequence.
 */
export function hoistToolImages(messages: Message[]): Message[] {
  const out: Message[] = [];
  let pending: ContentPart[] = [];
  const flush = (): void => {
    if (pending.length === 0) return;
    out.push({ role: "user", content: pending });
    pending = [];
  };
  for (const message of messages) {
    if (message.role === "tool") {
      if (!message.images?.length) {
        out.push(message);
        continue;
      }
      const { images, ...textOnly } = message;
      out.push(textOnly);
      for (const image of images) {
        pending.push({ type: "image", data: image.data, mime: image.mime });
      }
      continue;
    }
    // Merge into an adjacent user message instead of emitting two in a row:
    // Gemini rejects consecutive user turns.
    if (message.role === "user" && pending.length > 0) {
      out.push({
        role: "user",
        content: [...pending.splice(0), ...message.content],
      });
      continue;
    }
    flush();
    out.push(message);
  }
  flush();
  return out;
}
