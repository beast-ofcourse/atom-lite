export interface MessageQueueEntry {
  text: string;
  /** Prompt actually sent to the model when it differs from the displayed text. */
  modelText?: string;
  submittedAt: number;
}

export type QueueKind = "queued" | "steer";

export interface RecallEntry {
  kind: QueueKind;
  text: string;
}

function countBy(texts: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
  return counts;
}

/**
 * Drop recall-stack entries already delivered. The agent loop drains the
 * steering queue on its own, so the stack must revalidate against both
 * queues before anything can be recalled.
 */
export function pruneRecallStack(
  stack: RecallEntry[],
  messageQueue: MessageQueueEntry[],
  steeringQueue: string[],
): void {
  const counts: Record<QueueKind, Map<string, number>> = {
    queued: countBy(messageQueue.map((entry) => entry.text)),
    steer: countBy(steeringQueue),
  };
  const kept = stack.filter((entry) => {
    const remaining = counts[entry.kind].get(entry.text) ?? 0;
    if (remaining === 0) return false;
    counts[entry.kind].set(entry.text, remaining - 1);
    return true;
  });
  stack.length = 0;
  stack.push(...kept);
}

export function trackQueued(
  stack: RecallEntry[],
  messageQueue: MessageQueueEntry[],
  steeringQueue: string[],
  kind: QueueKind,
  text: string,
): void {
  stack.push({ kind, text });
  pruneRecallStack(stack, messageQueue, steeringQueue);
}

/** Remove and return the newest message still queued in either queue. */
export function recallLastQueued(
  stack: RecallEntry[],
  messageQueue: MessageQueueEntry[],
  steeringQueue: string[],
): string | undefined {
  pruneRecallStack(stack, messageQueue, steeringQueue);
  const entry = stack.pop();
  if (!entry) return undefined;
  if (entry.kind === "queued") {
    const index = messageQueue.map((item) => item.text).lastIndexOf(entry.text);
    if (index >= 0) messageQueue.splice(index, 1);
  } else {
    const index = steeringQueue.lastIndexOf(entry.text);
    if (index >= 0) steeringQueue.splice(index, 1);
  }
  return entry.text;
}
