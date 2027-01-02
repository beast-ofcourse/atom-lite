import type { AgentEvent } from "./types.js";

export interface AgentEventEnvelope<E extends { type: string } = AgentEvent> {
  readonly seq: number;
  readonly timestamp: number;
  readonly turnId: number;
  readonly event: E;
}

export type AgentEventListener<E = AgentEvent> = (event: E) => void;

export type AgentEventEnvelopeListener<
  E extends { type: string } = AgentEvent,
> = (envelope: AgentEventEnvelope<E>) => void;

export const DEFAULT_DELTA_EVENT_TYPES: ReadonlySet<string> = new Set([
  "assistant_delta",
  "thinking_delta",
  "tool_output",
  "tool_diff",
]);

export function isDeltaAgentEvent(event: { type: string }): boolean {
  return DEFAULT_DELTA_EVENT_TYPES.has(event.type);
}

export interface AsyncEventChannelOptions<T> {
  /**
   * Maximum number of buffered delta items retained while waiting for a slow
   * consumer. Defaults to 256. When > 0 and `isDelta?.(item)` returns true
   * while the buffered delta count >= `maxBufferedDeltas`, the oldest queued
   * delta is dropped while structural (non-delta) events are never dropped.
   * Pass 0 (or <= 0) to disable delta dropping.
   */
  maxBufferedDeltas?: number;
  /** Predicate identifying high-frequency delta items eligible for backpressure dropping. */
  isDelta?: (item: T) => boolean;
  /** Optional signal that terminates the channel when aborted. */
  signal?: AbortSignal;
  /**
   * Termination behavior when `signal` aborts:
   * - `"complete"` (default): closes cleanly without throwing.
   * - `"throw"`: terminates with `signal.reason` (or an `AbortError`).
   */
  abortMode?: "complete" | "throw";
  /** Invoked at most once when the channel completes, fails, aborts, or closes early. */
  onClose?: () => void;
}

interface QueueNode<T> {
  value: T;
  isDelta: boolean;
  prev: QueueNode<T> | null;
  next: QueueNode<T> | null;
  /** Next queued delta node in FIFO order (only populated when `isDelta` is true). */
  nextDelta: QueueNode<T> | null;
}

interface ChannelWaiter<T> {
  resolve: (result: IteratorResult<T>) => void;
  reject: (error: unknown) => void;
}

function abortErrorForSignal(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

export class AsyncEventChannel<T> implements AsyncIterable<T> {
  private readonly maxBufferedDeltas: number;
  private readonly isDelta: ((item: T) => boolean) | undefined;
  private readonly signal: AbortSignal | undefined;
  private readonly abortMode: "complete" | "throw";
  private readonly onClose: (() => void) | undefined;

  private head: QueueNode<T> | null = null;
  private tail: QueueNode<T> | null = null;
  private deltaHead: QueueNode<T> | null = null;
  private deltaTail: QueueNode<T> | null = null;
  private bufferedDeltas = 0;

  private readonly waiters: ChannelWaiter<T>[] = [];
  private _droppedCount = 0;
  private _closed = false;
  private hasError = false;
  private error: unknown = undefined;
  private errorDelivered = false;
  private onCloseCalled = false;
  private abortListener: (() => void) | undefined;

  constructor(options?: AsyncEventChannelOptions<T>) {
    const rawMax = options?.maxBufferedDeltas;
    if (rawMax === undefined) {
      this.maxBufferedDeltas = 256;
    } else if (Number.isFinite(rawMax) && rawMax > 0) {
      this.maxBufferedDeltas = Math.floor(rawMax);
    } else {
      this.maxBufferedDeltas = 0;
    }
    this.isDelta = options?.isDelta;
    this.signal = options?.signal;
    this.abortMode = options?.abortMode ?? "complete";
    this.onClose = options?.onClose;

    if (this.signal !== undefined) {
      if (this.signal.aborted) {
        this.handleAbort();
      } else {
        this.abortListener = () => {
          this.handleAbort();
        };
        this.signal.addEventListener("abort", this.abortListener, {
          once: true,
        });
      }
    }
  }

  get droppedCount(): number {
    return this._droppedCount;
  }

  get closed(): boolean {
    return this._closed;
  }

  push(item: T): void {
    if (this._closed) return;

    if (this.waiters.length > 0) {
      const waiter =
        this.waiters.length === 1 ? this.waiters.pop()! : this.waiters.shift()!;
      waiter.resolve({ value: item, done: false });
      return;
    }

    const delta =
      this.maxBufferedDeltas > 0 && this.isDelta !== undefined
        ? this.isDelta(item)
        : false;

    if (delta) {
      if (this.bufferedDeltas >= this.maxBufferedDeltas) {
        this.dropOldestDelta();
      }
      this.enqueueNode(item, true);
    } else {
      this.enqueueNode(item, false);
    }
  }

  complete(): void {
    if (this._closed) return;
    this._closed = true;
    this.detachSignal();
    this.resolveAllWaitersDone();
    this.invokeOnCloseOnce();
  }

  fail(error: unknown): void {
    if (this._closed) return;
    this._closed = true;
    this.hasError = true;
    this.detachSignal();

    if (this.waiters.length > 0) {
      const pending = this.waiters.splice(0, this.waiters.length);
      this.errorDelivered = true;
      this.error = undefined;
      pending[0]!.reject(error);
      for (let i = 1; i < pending.length; i++) {
        pending[i]!.resolve({ value: undefined as unknown as T, done: true });
      }
    } else {
      this.error = error;
      this.errorDelivered = false;
    }

    this.invokeOnCloseOnce();
  }

  close(): void {
    this._closed = true;
    this.clearBuffer();
    this.hasError = false;
    this.error = undefined;
    this.errorDelivered = true;
    this.detachSignal();
    this.resolveAllWaitersDone();
    this.invokeOnCloseOnce();
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    const self = this;
    const iterator: AsyncIterableIterator<T> = {
      next(): Promise<IteratorResult<T>> {
        return self.nextItem();
      },
      return(value?: unknown): Promise<IteratorResult<T>> {
        self.close();
        if (value === undefined) {
          return Promise.resolve({
            value: undefined as unknown as T,
            done: true,
          });
        }
        return Promise.resolve(value).then((resolved) => ({
          value: resolved as T,
          done: true,
        }));
      },
      throw(error?: unknown): Promise<IteratorResult<T>> {
        self.close();
        return Promise.reject(error);
      },
      [Symbol.asyncIterator](): AsyncIterableIterator<T> {
        return iterator;
      },
    };
    return iterator;
  }

  private nextItem(): Promise<IteratorResult<T>> {
    if (this.head !== null) {
      const value = this.shiftBuffer();
      return Promise.resolve({ value, done: false });
    }

    if (this.hasError && !this.errorDelivered) {
      this.errorDelivered = true;
      const err = this.error;
      this.error = undefined;
      return Promise.reject(err);
    }

    if (this._closed) {
      return Promise.resolve({
        value: undefined as unknown as T,
        done: true,
      });
    }

    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  private enqueueNode(value: T, isDelta: boolean): void {
    const node: QueueNode<T> = {
      value,
      isDelta,
      prev: this.tail,
      next: null,
      nextDelta: null,
    };
    if (this.tail !== null) {
      this.tail.next = node;
    } else {
      this.head = node;
    }
    this.tail = node;

    if (isDelta) {
      if (this.deltaTail !== null) {
        this.deltaTail.nextDelta = node;
      } else {
        this.deltaHead = node;
      }
      this.deltaTail = node;
      this.bufferedDeltas++;
    }
  }

  private dropOldestDelta(): void {
    const victim = this.deltaHead;
    if (victim === null) return;

    this.deltaHead = victim.nextDelta;
    if (this.deltaHead === null) {
      this.deltaTail = null;
    }
    victim.nextDelta = null;

    if (victim.prev !== null) {
      victim.prev.next = victim.next;
    } else {
      this.head = victim.next;
    }
    if (victim.next !== null) {
      victim.next.prev = victim.prev;
    } else {
      this.tail = victim.prev;
    }
    victim.prev = null;
    victim.next = null;

    this.bufferedDeltas--;
    this._droppedCount++;
  }

  private shiftBuffer(): T {
    const node = this.head!;
    this.head = node.next;
    if (this.head !== null) {
      this.head.prev = null;
    } else {
      this.tail = null;
    }
    node.prev = null;
    node.next = null;

    if (node.isDelta) {
      this.deltaHead = node.nextDelta;
      if (this.deltaHead === null) {
        this.deltaTail = null;
      }
      node.nextDelta = null;
      this.bufferedDeltas--;
    }

    return node.value;
  }

  private clearBuffer(): void {
    this.head = null;
    this.tail = null;
    this.deltaHead = null;
    this.deltaTail = null;
    this.bufferedDeltas = 0;
  }

  private resolveAllWaitersDone(): void {
    if (this.waiters.length === 0) return;
    const pending = this.waiters.splice(0, this.waiters.length);
    for (let i = 0; i < pending.length; i++) {
      pending[i]!.resolve({ value: undefined as unknown as T, done: true });
    }
  }

  private handleAbort(): void {
    if (this._closed) return;
    if (this.abortMode === "throw") {
      const reason = abortErrorForSignal(this.signal!);
      this.clearBuffer();
      this.fail(reason);
    } else {
      this.close();
    }
  }

  private detachSignal(): void {
    if (this.signal !== undefined && this.abortListener !== undefined) {
      this.signal.removeEventListener("abort", this.abortListener);
      this.abortListener = undefined;
    }
  }

  private invokeOnCloseOnce(): void {
    if (this.onCloseCalled) return;
    this.onCloseCalled = true;
    this.onClose?.();
  }
}

export interface AgentEventBusOptions<E extends { type: string } = AgentEvent> {
  primarySink?: AgentEventListener<E>;
  /**
   * Maximum number of recent `AgentEventEnvelope` records retained in a
   * bounded ring buffer. Defaults to 0 (no history allocation).
   */
  maxHistory?: number;
  /**
   * Called when any listener throws during `emit()`. Errors thrown by
   * `onListenerError` itself are also swallowed so `emit()` never throws.
   */
  onListenerError?: (error: unknown, event: E) => void;
  /** Injectable wall-clock timestamp provider. Defaults to `Date.now`. */
  now?: () => number;
}

interface ListenerEntry<Fn> {
  readonly fn: Fn;
  active: boolean;
}

interface TypedListenerEntry<E> {
  readonly fn: (event: E) => void;
  readonly once: boolean;
  active: boolean;
}

const EMPTY_ENVELOPES: readonly never[] = Object.freeze([]);

export class AgentEventBus<E extends { type: string } = AgentEvent> {
  private primarySink: AgentEventListener<E> | undefined;
  private readonly maxHistory: number;
  private readonly onListenerError:
    ((error: unknown, event: E) => void) | undefined;
  private readonly now: () => number;

  private wildcardListeners: readonly ListenerEntry<AgentEventListener<E>>[] =
    [];
  private readonly typedListeners = new Map<
    string,
    readonly TypedListenerEntry<E>[]
  >();
  private envelopeListeners: readonly ListenerEntry<
    AgentEventEnvelopeListener<E>
  >[] = [];

  private typedListenerCount = 0;
  private totalListenerCount = 0;

  private seq = 0;
  private activeTurnId = 0;

  private historyBuffer: Array<AgentEventEnvelope<E> | undefined> | null = null;
  private historyStart = 0;
  private historyCount = 0;

  constructor(options?: AgentEventBusOptions<E>) {
    const rawHistory = options?.maxHistory;
    this.maxHistory =
      typeof rawHistory === "number" &&
      Number.isFinite(rawHistory) &&
      rawHistory > 0
        ? Math.floor(rawHistory)
        : 0;
    this.onListenerError = options?.onListenerError;
    this.now = options?.now ?? Date.now;
    if (options?.primarySink !== undefined) {
      this.primarySink = options.primarySink;
      this.totalListenerCount = 1;
    }
  }

  setPrimarySink(sink: AgentEventListener<E> | undefined): void {
    const hadSink = this.primarySink !== undefined;
    const hasSink = sink !== undefined;
    if (!hadSink && hasSink) {
      this.totalListenerCount++;
    } else if (hadSink && !hasSink) {
      this.totalListenerCount--;
    }
    this.primarySink = sink;
  }

  getPrimarySink(): AgentEventListener<E> | undefined {
    return this.primarySink;
  }

  subscribe(listener: AgentEventListener<E>): () => void {
    const entry: ListenerEntry<AgentEventListener<E>> = {
      fn: listener,
      active: true,
    };
    this.wildcardListeners = [...this.wildcardListeners, entry];
    this.totalListenerCount++;
    return () => {
      if (!entry.active) return;
      entry.active = false;
      this.wildcardListeners = this.wildcardListeners.filter(
        (item) => item !== entry,
      );
      this.totalListenerCount--;
    };
  }

  on<K extends E["type"]>(
    type: K,
    listener: (event: Extract<E, { type: K }>) => void,
  ): () => void {
    return this.addTypedListener(type, listener, false);
  }

  once<K extends E["type"]>(
    type: K,
    listener: (event: Extract<E, { type: K }>) => void,
  ): () => void {
    return this.addTypedListener(type, listener, true);
  }

  subscribeEnvelopes(listener: AgentEventEnvelopeListener<E>): () => void {
    const entry: ListenerEntry<AgentEventEnvelopeListener<E>> = {
      fn: listener,
      active: true,
    };
    this.envelopeListeners = [...this.envelopeListeners, entry];
    this.totalListenerCount++;
    return () => {
      if (!entry.active) return;
      entry.active = false;
      this.envelopeListeners = this.envelopeListeners.filter(
        (item) => item !== entry,
      );
      this.totalListenerCount--;
    };
  }

  setActiveTurnId(turnId: number): void {
    this.activeTurnId = turnId;
  }

  getActiveTurnId(): number {
    return this.activeTurnId;
  }

  emit(event: E): void {
    if (this.totalListenerCount === 0 && this.maxHistory === 0) {
      return;
    }

    const primary = this.primarySink;
    const wildcards = this.wildcardListeners;
    const typed =
      this.typedListenerCount > 0
        ? this.typedListeners.get(event.type)
        : undefined;
    const envelopes = this.envelopeListeners;
    const hasEnvelopeWork = this.maxHistory > 0 || envelopes.length > 0;

    if (
      primary === undefined &&
      wildcards.length === 0 &&
      (typed === undefined || typed.length === 0) &&
      !hasEnvelopeWork
    ) {
      return;
    }

    let envelope: AgentEventEnvelope<E> | undefined;
    if (hasEnvelopeWork) {
      envelope = {
        seq: ++this.seq,
        timestamp: this.now(),
        turnId: this.activeTurnId,
        event,
      };
      if (this.maxHistory > 0) {
        this.pushHistory(envelope);
      }
    }

    if (primary !== undefined) {
      try {
        primary(event);
      } catch (error) {
        this.handleListenerError(error, event);
      }
    }

    for (let i = 0; i < wildcards.length; i++) {
      const entry = wildcards[i]!;
      if (!entry.active) continue;
      try {
        entry.fn(event);
      } catch (error) {
        this.handleListenerError(error, event);
      }
    }

    if (typed !== undefined) {
      for (let i = 0; i < typed.length; i++) {
        const entry = typed[i]!;
        if (!entry.active) continue;
        if (entry.once) {
          this.removeTypedEntry(event.type, entry);
        }
        try {
          entry.fn(event);
        } catch (error) {
          this.handleListenerError(error, event);
        }
      }
    }

    if (envelope !== undefined) {
      for (let i = 0; i < envelopes.length; i++) {
        const entry = envelopes[i]!;
        if (!entry.active) continue;
        try {
          entry.fn(envelope);
        } catch (error) {
          this.handleListenerError(error, event);
        }
      }
    }
  }

  createStream(
    options?: Omit<AsyncEventChannelOptions<E>, "onClose">,
  ): AsyncEventChannel<E> {
    let unsubscribe: (() => void) | undefined;
    let closedEarly = false;
    const channel = new AsyncEventChannel<E>({
      ...options,
      isDelta:
        options && "isDelta" in options ? options.isDelta : isDeltaAgentEvent,
      onClose: () => {
        closedEarly = true;
        unsubscribe?.();
      },
    });
    if (!closedEarly) {
      unsubscribe = this.subscribe((event) => {
        channel.push(event);
      });
    }
    return channel;
  }

  recentEvents(): readonly AgentEventEnvelope<E>[] {
    if (this.historyCount === 0 || this.historyBuffer === null) {
      return EMPTY_ENVELOPES;
    }
    const out = new Array<AgentEventEnvelope<E>>(this.historyCount);
    const cap = this.maxHistory;
    for (let i = 0; i < this.historyCount; i++) {
      out[i] = this.historyBuffer[(this.historyStart + i) % cap]!;
    }
    return out;
  }

  clearHistory(): void {
    this.historyBuffer = null;
    this.historyStart = 0;
    this.historyCount = 0;
  }

  hasListeners(): boolean {
    return this.totalListenerCount > 0;
  }

  /** True when emitting an event will be observed by a listener or recorded in history. */
  isObserved(): boolean {
    return this.totalListenerCount > 0 || this.maxHistory > 0;
  }

  listenerCount(): number {
    return this.totalListenerCount;
  }

  clear(): void {
    this.primarySink = undefined;

    for (let i = 0; i < this.wildcardListeners.length; i++) {
      this.wildcardListeners[i]!.active = false;
    }
    this.wildcardListeners = [];

    for (const bucket of this.typedListeners.values()) {
      for (let i = 0; i < bucket.length; i++) {
        bucket[i]!.active = false;
      }
    }
    this.typedListeners.clear();
    this.typedListenerCount = 0;

    for (let i = 0; i < this.envelopeListeners.length; i++) {
      this.envelopeListeners[i]!.active = false;
    }
    this.envelopeListeners = [];

    this.totalListenerCount = 0;
    this.clearHistory();
  }

  private addTypedListener<K extends E["type"]>(
    type: K,
    listener: (event: Extract<E, { type: K }>) => void,
    once: boolean,
  ): () => void {
    const entry: TypedListenerEntry<E> = {
      fn: listener as (event: E) => void,
      once,
      active: true,
    };
    const existing = this.typedListeners.get(type);
    this.typedListeners.set(
      type,
      existing !== undefined ? [...existing, entry] : [entry],
    );
    this.typedListenerCount++;
    this.totalListenerCount++;
    return () => {
      this.removeTypedEntry(type, entry);
    };
  }

  private removeTypedEntry(type: string, entry: TypedListenerEntry<E>): void {
    if (!entry.active) return;
    entry.active = false;
    const existing = this.typedListeners.get(type);
    if (existing !== undefined) {
      const next = existing.filter((item) => item !== entry);
      if (next.length === 0) {
        this.typedListeners.delete(type);
      } else {
        this.typedListeners.set(type, next);
      }
    }
    this.typedListenerCount--;
    this.totalListenerCount--;
  }

  private pushHistory(envelope: AgentEventEnvelope<E>): void {
    if (this.maxHistory <= 0) return;
    if (this.historyBuffer === null) {
      this.historyBuffer = new Array<AgentEventEnvelope<E> | undefined>(
        this.maxHistory,
      );
    }
    if (this.historyCount < this.maxHistory) {
      const idx = (this.historyStart + this.historyCount) % this.maxHistory;
      this.historyBuffer[idx] = envelope;
      this.historyCount++;
    } else {
      this.historyBuffer[this.historyStart] = envelope;
      this.historyStart = (this.historyStart + 1) % this.maxHistory;
    }
  }

  private handleListenerError(error: unknown, event: E): void {
    const handler = this.onListenerError;
    if (handler === undefined) return;
    try {
      handler(error, event);
    } catch {
      // Fault isolation: emitting must never throw even if onListenerError throws.
    }
  }
}
