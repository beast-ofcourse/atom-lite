export type ApprovalMode = "ask" | "trusted" | "deny";

export type ApprovalDecision = "approve" | "deny" | "trust-session";

export interface ApprovalRequest {
  command: string;
  cwd: string;
  timeoutMs: number;
  sandboxed: boolean;
  /** Tool that raised the request, when known (e.g. bash, write, edit, read). */
  tool?: string;
}

export type ApprovalHandler = (
  request: ApprovalRequest,
) => Promise<ApprovalDecision>;

export interface ApprovalContext {
  mode: ApprovalMode;
  handler?: ApprovalHandler;
  isTrusted: () => boolean;
  trustSession: () => void;
  /** Clear session trust, e.g. when the user starts a new conversation. */
  resetTrust?: () => void;
  nonInteractive: boolean;
}

const queues = new WeakMap<ApprovalContext, Promise<void>>();

/** One prompt at a time: a turn may run several tools that all need approval. */
function serialize<T>(
  ctx: ApprovalContext,
  task: () => Promise<T>,
): Promise<T> {
  const previous = queues.get(ctx) ?? Promise.resolve();
  const next = previous.then(task);
  queues.set(
    ctx,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

export async function checkApproval(
  ctx: ApprovalContext,
  request: ApprovalRequest,
  signal?: AbortSignal,
): Promise<{ allowed: boolean; trusted: boolean }> {
  if (ctx.mode === "deny") {
    return { allowed: false, trusted: false };
  }
  const handler = ctx.handler;
  if (ctx.nonInteractive || !handler) {
    return { allowed: false, trusted: false };
  }
  return serialize(ctx, async () => {
    if (ctx.mode === "trusted" || ctx.isTrusted()) {
      return { allowed: true, trusted: ctx.isTrusted() };
    }
    const denied = { allowed: false, trusted: false };
    type HandlerOutcome =
      { kind: "handler"; decision: ApprovalDecision } | { kind: "denied" };
    const handlerOutcome: Promise<HandlerOutcome> = (async () =>
      handler(request))().then((decision): HandlerOutcome => ({
      kind: "handler",
      decision,
    }));
    // A handler losing the race may reject later; that must not surface as an
    // unhandled rejection.
    handlerOutcome.catch(() => {});
    const races: Promise<HandlerOutcome>[] = [handlerOutcome];
    let onAbort: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    if (signal) {
      const abortPromise = new Promise<HandlerOutcome>((resolve) => {
        if (signal.aborted) {
          resolve({ kind: "denied" });
          return;
        }
        onAbort = () => resolve({ kind: "denied" });
        signal.addEventListener("abort", onAbort, { once: true });
      });
      races.push(abortPromise);
    }
    if (request.timeoutMs > 0) {
      const timeoutPromise = new Promise<HandlerOutcome>((resolve) => {
        timer = setTimeout(
          () => resolve({ kind: "denied" }),
          request.timeoutMs,
        );
      });
      races.push(timeoutPromise);
    }
    try {
      const outcome = await Promise.race(races);
      if (outcome.kind !== "handler") return denied;
      if (outcome.decision === "approve")
        return { allowed: true, trusted: false };
      if (outcome.decision === "trust-session") {
        ctx.trustSession();
        return { allowed: true, trusted: true };
      }
      return denied;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  });
}
