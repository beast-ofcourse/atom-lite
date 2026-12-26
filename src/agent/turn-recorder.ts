import type { Message } from "../types.js";
import type { AtomEvent } from "../extensions/types.js";
import { costForUsage, type PricingMap } from "../usage/pricing.js";

export interface TurnRecorderOptions {
  session: {
    appendMessage(message: Message): void;
    appendEvent?(event: unknown): void;
  };
  onEvent?: (event: unknown) => void;
  extensionDispatch?: (
    event: AtomEvent,
    payload: any,
  ) => Promise<any[]> | any[];
  prices?: Record<string, unknown> | undefined;
  provider?: string;
  model?: string;
}

export class TurnRecorder {
  private session: TurnRecorderOptions["session"];
  private onEvent: TurnRecorderOptions["onEvent"];
  private extensionDispatch: TurnRecorderOptions["extensionDispatch"];
  private prices: TurnRecorderOptions["prices"];
  private provider: TurnRecorderOptions["provider"];
  private model: TurnRecorderOptions["model"];

  constructor(options: TurnRecorderOptions) {
    this.session = options.session;
    this.onEvent = options.onEvent;
    this.extensionDispatch = options.extensionDispatch;
    this.prices = options.prices;
    this.provider = options.provider;
    this.model = options.model;
  }

  async recordAssistant(
    response: {
      message: Message;
      toolCalls?: Array<{
        id: string;
        name: string;
        arguments: Record<string, unknown>;
      }>;
      usage?: {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
      };
      metadata?: Record<string, unknown>;
      elapsedMs?: number;
      thinkingMs?: number;
    },
    streamedText: string,
  ): Promise<string> {
    let message: Message = response.message;
    if (
      message.role === "assistant" &&
      !message.thinking &&
      response?.metadata?.thinking
    ) {
      (message as any).thinking = response.metadata.thinking;
    }
    await this.extensionDispatch?.("message_start", {
      type: "message_start",
      message,
    });
    const results = await this.extensionDispatch?.("message_end", {
      type: "message_end",
      message,
    });
    const replacement = Array.isArray(results)
      ? results.find((x: any) => x && x.message)?.message
      : (results as any)?.message;
    const originalThinking =
      message.role === "assistant" ? (message as any).thinking : undefined;
    if (
      replacement &&
      typeof replacement === "object" &&
      (replacement as any).role === message.role
    ) {
      message = replacement as Message;
      if (
        message.role === "assistant" &&
        !message.thinking &&
        originalThinking
      ) {
        (message as any).thinking = originalThinking;
      }
    }
    this.session.appendMessage(message);
    const text =
      streamedText ||
      (Array.isArray(message.content)
        ? message.content
            .map((p: any) => (p?.type === "text" ? p.text : ""))
            .join("")
        : typeof message.content === "string"
          ? message.content
          : "");
    if (response.usage) {
      const cost = costForUsage(
        this.provider,
        this.model ?? "",
        response.usage,
        { userPrices: this.prices as PricingMap | undefined },
      );
      const usageEvent = {
        type: "usage",
        input: response.usage.input,
        output: response.usage.output,
        cacheRead: response.usage.cacheRead,
        cacheWrite: response.usage.cacheWrite,
        cost,
        ...(this.provider ? { provider: this.provider } : {}),
        model: this.model,
        elapsedMs: response.elapsedMs,
        thinkingMs: response.thinkingMs,
      };
      // Persisted so a resumed session can rebuild the footer totals.
      this.session.appendEvent?.(usageEvent);
      this.onEvent?.(usageEvent);
    }
    // Even without usage, surface reasoning time if available.
    if (!response.usage && response.thinkingMs !== undefined) {
      this.onEvent?.({
        type: "usage",
        elapsedMs: response.elapsedMs,
        thinkingMs: response.thinkingMs,
      });
    }
    const toolCalls =
      response.toolCalls?.length || response.message.role !== "assistant"
        ? (response.toolCalls ?? [])
        : (response.message.toolCalls ?? []);
    if (toolCalls.length === 0) {
      this.onEvent?.({ type: "final", text });
    } else {
      for (const call of toolCalls) {
        this.onEvent?.({
          type: "tool_call",
          id: call.id,
          name: call.name,
          args: call.arguments,
        });
      }
    }
    return text;
  }

  recordToolResult(result: {
    toolCallId: string;
    name: string;
    content: string;
    isError?: boolean;
    diff?: string[];
    images?: Array<{ data: string; mime: string }>;
  }): void {
    this.session.appendMessage({
      role: "tool",
      toolCallId: result.toolCallId,
      name: result.name,
      content: result.content,
      images: result.images,
      isError: result.isError,
      diff: Array.isArray(result.diff) ? result.diff : undefined,
    });
    this.onEvent?.({
      type: "tool_result",
      toolCallId: result.toolCallId,
      name: result.name,
      content: result.content,
      isError: result.isError,
      diff: result.diff,
    });
  }
}
