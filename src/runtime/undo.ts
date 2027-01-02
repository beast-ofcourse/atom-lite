import type { Message } from "../types.js";
import { Snapshot, type SnapshotDiff } from "./snapshot.js";

export interface UndoRecord {
  messageID: string;
  snapshot?: string;
  afterSnapshot?: string;
  files: string[];
  diff: SnapshotDiff[];
  messageCountBefore: number;
  messageCountAfter: number;
  droppedMessages?: Message[];
  prompt?: string;
  restoreFilesOnRedo?: boolean;
}

interface SessionLike {
  workspace?: string;
  messages: Message[];
  undoStack?: UndoRecord[];
  redoStack?: UndoRecord[];
  pendingSnapshot?: string;
  pendingMessageCount?: number;
  appendMessage?(message: Message): void;
  truncateToMessageCount?(count: number): Promise<void> | void;
}

function workspaceOf(session: SessionLike): string {
  return session.workspace ?? process.cwd();
}

function snapshotFor(session: SessionLike): Snapshot {
  return new Snapshot(workspaceOf(session), { allowSyntheticRepo: false });
}

function undoStack(session: SessionLike): UndoRecord[] {
  session.undoStack ??= [];
  return session.undoStack;
}

function redoStack(session: SessionLike): UndoRecord[] {
  session.redoStack ??= [];
  return session.redoStack;
}

/**
 * Drop every message after `count` on the active branch. Tree-backed
 * sessions rewrite their log (preserving sibling branches and leaving
 * sequencing to the store); sessions without that API fall back to
 * truncating the live messages array.
 */
async function truncateSessionMessages(
  session: SessionLike,
  count: number,
): Promise<void> {
  if (typeof session.truncateToMessageCount === "function") {
    await session.truncateToMessageCount(count);
    if (session.messages.length > count) {
      session.messages.length = count;
    }
    return;
  }
  session.messages.length = count;
}

export class UndoManager {
  async captureBefore(session: SessionLike): Promise<string | undefined> {
    const snapshot = await snapshotFor(session).capture();
    session.pendingSnapshot = snapshot;
    session.pendingMessageCount = session.messages.length;
    return snapshot;
  }

  async commitTurn(
    session: SessionLike,
    options: {
      before?: string;
      after?: string;
      messageCountBefore?: number;
      messageCountAfter?: number;
      messageID?: string;
      prompt?: string;
    } = {},
  ): Promise<UndoRecord | undefined> {
    const before = options.before ?? session.pendingSnapshot;
    const snapshot = snapshotFor(session);
    const after = before
      ? (options.after ?? (await snapshot.capture()))
      : undefined;
    let files: string[] = [];
    let diff: SnapshotDiff[] = [];
    if (before && after && before !== after) {
      files = await snapshot.files({ from: before, to: after });
      diff = await snapshot.diff({ from: before, to: after });
    }
    const record: UndoRecord = {
      messageID:
        options.messageID ??
        `turn-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      snapshot: before,
      afterSnapshot: after,
      files,
      diff,
      messageCountBefore:
        options.messageCountBefore ??
        session.pendingMessageCount ??
        session.messages.length,
      messageCountAfter: options.messageCountAfter ?? session.messages.length,
      prompt: options.prompt,
    };
    undoStack(session).push(record);
    redoStack(session).length = 0;
    session.pendingSnapshot = undefined;
    session.pendingMessageCount = undefined;
    return record;
  }

  async undoTo(
    session: SessionLike,
    target: UndoRecord,
    options?: { restoreFiles?: boolean },
  ): Promise<UndoRecord[]> {
    const stack = undoStack(session);
    if (!stack.includes(target)) return [];
    const restoreFiles = options?.restoreFiles !== false;
    const popped: UndoRecord[] = [];
    for (let index = stack.length - 1; ; index--) {
      const record = stack[index];
      popped.push(record);
      if (record === target) break;
    }
    if (restoreFiles) {
      for (const record of popped) {
        if (record.snapshot && record.files.length > 0) {
          await snapshotFor(session).restore({
            files: new Map(record.files.map((file) => [file, record.snapshot])),
          });
        }
      }
    }
    const redo = redoStack(session);
    for (const record of popped) {
      const droppedMessages = session.messages.slice(record.messageCountBefore);
      let failure: { error: unknown } | undefined;
      try {
        await truncateSessionMessages(session, record.messageCountBefore);
      } catch (error) {
        failure = { error };
      }
      if (
        failure !== undefined &&
        session.messages.length > record.messageCountBefore
      ) {
        throw failure.error;
      }
      record.restoreFilesOnRedo = restoreFiles;
      record.droppedMessages = droppedMessages;
      stack.pop();
      redo.push(record);
      if (failure !== undefined) throw failure.error;
    }
    return popped;
  }

  async undo(session: SessionLike): Promise<UndoRecord | undefined> {
    const stack = undoStack(session);
    const record = stack[stack.length - 1];
    if (!record) return undefined;
    const [undone] = await this.undoTo(session, record);
    return undone;
  }

  async redo(session: SessionLike): Promise<UndoRecord | undefined> {
    const stack = redoStack(session);
    const record = stack[stack.length - 1];
    if (!record) return undefined;
    if (
      record.restoreFilesOnRedo !== false &&
      record.afterSnapshot &&
      record.files.length > 0
    ) {
      await snapshotFor(session).restore({
        files: new Map(
          record.files.map((file) => [file, record.afterSnapshot]),
        ),
      });
    }
    stack.pop();
    if (record.droppedMessages?.length) {
      if (
        typeof session.truncateToMessageCount === "function" &&
        typeof session.appendMessage === "function"
      ) {
        // Undo rewrote the durable log, so redo re-appends the dropped
        // messages as new entries instead of resurrecting stale ones.
        for (const message of record.droppedMessages) {
          session.appendMessage(message);
        }
      } else {
        session.messages.push(...record.droppedMessages);
      }
    }
    undoStack(session).push(record);
    return record;
  }

  clearRedo(session: SessionLike): void {
    redoStack(session).length = 0;
  }

  clear(session: SessionLike): void {
    undoStack(session).length = 0;
    redoStack(session).length = 0;
    session.pendingSnapshot = undefined;
    session.pendingMessageCount = undefined;
  }

  hasUndo(session: SessionLike): boolean {
    return undoStack(session).length > 0;
  }

  hasRecord(session: SessionLike, record: UndoRecord): boolean {
    return undoStack(session).includes(record);
  }

  hasRedo(session: SessionLike): boolean {
    return redoStack(session).length > 0;
  }
}
