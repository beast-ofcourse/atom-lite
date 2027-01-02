import { AgentEventBus, type AgentEventListener } from "../agent/event-bus.js";
import { computeRestoredUsageTotals } from "../agent/session-sync.js";
import type {
  AgentTurnPhase,
  SteeringSource,
  TurnOutcome,
  TurnStateSnapshot,
} from "../agent/state-machine.js";
import type {
  AgentEvent,
  AgentSession,
  ContextUsage,
  RunAgentTurnOptions,
} from "../agent/types.js";
import type { AgentPersona } from "../agents/registry.js";
import type { CodeModeSurface } from "../codemode/selection.js";
import {
  checkGoalCompletion,
  type GoalCriterionInput,
  type GoalHistoryEntry,
  type GoalState,
} from "../runtime/goal.js";
import type {
  DaemonEvent,
  DaemonEventPayloads,
  SessionState,
  SessionTreeResponse,
  TurnCompletedEventData,
  TurnOutcomeKind,
  TurnReplay,
} from "../server/protocol.js";
import { eventToMessage, type SessionEvent } from "../sessions/events.js";
import {
  buildTree,
  collectBranchSummaryEntries,
  contextMessagesFromEntries,
  getActivePath,
  getEntriesChildren,
  isLabelEntry,
  normalizeEntries,
  resolveTreeNavigationTarget,
  type SessionTreeNode,
  type TreeNavigationTarget,
} from "../sessions/tree.js";
import type { Tool } from "../tools/types.js";
import type { Message, ModelVariant } from "../types.js";
import type { AtomLiteClient } from "./client.js";

function cloneGoal(goal: GoalState | null): GoalState | null {
  if (!goal) return null;
  return {
    ...goal,
    criteria: [...goal.criteria],
    items: Array.isArray(goal.items)
      ? goal.items.map((item) => ({
          ...item,
          ...(item.check ? { check: { ...item.check } } : {}),
        }))
      : [],
    ...(goal.review
      ? {
          review: {
            ...goal.review,
            ...(goal.review.pendingCriteriaEvidence
              ? {
                  pendingCriteriaEvidence: {
                    ...goal.review.pendingCriteriaEvidence,
                  },
                }
              : {}),
            ...(goal.review.rounds
              ? {
                  rounds: goal.review.rounds.map((r) => ({
                    ...r,
                    ...(r.findings
                      ? { findings: r.findings.map((f) => ({ ...f })) }
                      : {}),
                  })),
                }
              : {}),
          },
        }
      : {}),
    ...(goal.history
      ? { history: goal.history.map((h) => ({ ...h })) }
      : {}),
  };
}

function cloneSessionState(state: SessionState): SessionState {
  return {
    ...state,
    approvals: { ...state.approvals },
    goal: cloneGoal(state.goal),
    ...(state.goalHistory
      ? { goalHistory: state.goalHistory.map((h) => ({ ...h })) }
      : {}),
    ...(state.context ? { context: { ...state.context } } : {}),
    ...(state.usage ? { usage: { ...state.usage } } : {}),
    pending: {
      approvals: state.pending.approvals.map((item) => ({
        ...item,
        request: { ...item.request },
      })),
      questions: state.pending.questions.map((item) => ({
        ...item,
        questions: item.questions.map((q) => ({
          ...q,
          options: q.options.map((opt) => ({ ...opt })),
        })),
      })),
      extensionUi: state.pending.extensionUi.map((item) => ({
        ...item,
        ...(item.options ? { options: [...item.options] } : {}),
      })),
    },
  };
}

function eventSessionId(event: DaemonEvent): string | undefined {
  if (typeof event.sessionId === "string" && event.sessionId) {
    return event.sessionId;
  }
  if (event.data && typeof event.data === "object") {
    const record = event.data as Record<string, unknown>;
    if (typeof record.sessionId === "string" && record.sessionId) {
      return record.sessionId;
    }
    if (
      record.session &&
      typeof record.session === "object" &&
      typeof (record.session as Record<string, unknown>).id === "string"
    ) {
      return (record.session as Record<string, unknown>).id as string;
    }
  }
  return undefined;
}

function createZeroPhaseDurations(): Record<AgentTurnPhase, number> {
  return {
    idle: 0,
    preparing: 0,
    building_context: 0,
    streaming_model: 0,
    retrying_model: 0,
    executing_tools: 0,
    verifying_stop: 0,
    reviewing_goal: 0,
    settling: 0,
    completed: 0,
    aborted: 0,
    failed: 0,
  };
}

function mapDaemonOutcome(outcome: TurnOutcomeKind): TurnOutcome {
  switch (outcome) {
    case "completed":
      return "completed";
    case "aborted":
      return "aborted";
    case "error":
      return "failed";
    case "interrupted":
      return "terminated";
  }
}

function makeMirrorPersona(name: string): AgentPersona {
  return {
    name,
    description: "",
    mode: "primary",
    permissions: {},
    body: "",
    source: "bundled",
    path: "",
  };
}

export class RemoteSession implements AgentSession {
  private readonly client: AtomLiteClient;
  private state: SessionState;
  events: SessionEvent[] = [];
  messages: Message[] = [];
  private treeEntries: SessionEvent[] = [];
  private treeNodes: SessionTreeNode[] = [];
  private treeLeafId: string | null = null;
  private hasTreeCache = false;
  private latestReplay: TurnReplay | undefined;

  constructor(
    client: AtomLiteClient,
    initialState: SessionState,
    initialEvents: readonly SessionEvent[] = [],
  ) {
    this.client = client;
    this.state = cloneSessionState(initialState);
    this.replaceEvents(initialEvents);
  }

  get id(): string {
    return this.state.id;
  }

  get workspace(): string {
    return this.state.workspace;
  }

  set workspace(value: string) {
    this.state.workspace = value;
  }

  get provider(): string {
    return this.state.provider;
  }

  get model(): string {
    return this.state.model;
  }

  get variant(): string {
    return this.state.variant;
  }

  get mode(): "plan" | "yolo" {
    return this.state.mode;
  }

  get agent(): string | null {
    return this.state.agent;
  }

  get codeMode(): "direct" | "hybrid" | "execute" {
    return this.state.codeMode;
  }

  get title(): string {
    return this.state.title;
  }

  get bashOnly(): boolean {
    return this.state.bashOnly;
  }

  get trusted(): boolean {
    return this.state.trusted;
  }

  get running(): boolean {
    return this.state.running;
  }

  get turnId(): string | null {
    return this.state.turnId;
  }

  get goal(): GoalState | null {
    return cloneGoal(this.state.goal);
  }

  get goalHistory(): GoalHistoryEntry[] {
    return (this.state.goalHistory ?? this.state.goal?.history ?? []).map(
      (h) => ({ ...h }),
    );
  }

  get approvals(): SessionState["approvals"] {
    return this.state.approvals;
  }

  get pending(): SessionState["pending"] {
    return this.state.pending;
  }

  get replay(): TurnReplay | undefined {
    return this.latestReplay;
  }

  getState(): SessionState {
    return cloneSessionState(this.state);
  }

  updateState(next: SessionState): void {
    this.state = cloneSessionState(next);
  }

  replaceEvents(nextEvents: readonly SessionEvent[]): void {
    this.events.length = 0;
    this.messages.length = 0;
    for (const entry of nextEvents) {
      if (!isLabelEntry(entry)) {
        this.events.push(entry);
      }
      const message = eventToMessage(entry);
      if (message) {
        this.messages.push(message);
      }
    }
  }

  private hasEvent(
    candidate: SessionEvent,
    list: readonly SessionEvent[],
  ): boolean {
    if (typeof candidate.id === "string" && candidate.id) {
      return list.some((existing) => existing.id === candidate.id);
    }
    if (typeof candidate.seq === "number") {
      return list.some(
        (existing) =>
          existing.seq === candidate.seq &&
          existing.type === candidate.type &&
          existing.timestamp === candidate.timestamp,
      );
    }
    return false;
  }

  private appendIncomingEvent(entry: SessionEvent): void {
    if (!isLabelEntry(entry)) {
      if (this.hasEvent(entry, this.events)) return;
      this.events.push(entry);
      const message = eventToMessage(entry);
      if (message) {
        this.messages.push(message);
      }
    }
    if (entry.type === "session_renamed" && typeof entry.title === "string") {
      this.state.title = entry.title;
    }
    if (this.hasTreeCache && !this.hasEvent(entry, this.treeEntries)) {
      this.treeEntries.push(entry);
      if (!isLabelEntry(entry) && typeof entry.id === "string" && entry.id) {
        this.treeLeafId = entry.id;
      }
      this.treeNodes = buildTree(this.treeEntries, this.treeLeafId);
    }
  }

  async syncFromServer(): Promise<{
    session: SessionState;
    events: SessionEvent[];
    replay?: TurnReplay;
  }> {
    const [getRes, events] = await Promise.all([
      this.client.getSession(this.state.id),
      this.client.sessionEvents(this.state.id),
    ]);
    this.state = cloneSessionState(getRes.session);
    this.latestReplay = getRes.replay;
    this.replaceEvents(events);
    return {
      session: this.getState(),
      events: [...this.events],
      ...(getRes.replay !== undefined ? { replay: getRes.replay } : {}),
    };
  }

  async refreshTree(): Promise<SessionTreeResponse> {
    const res = await this.client.sessionTree(this.state.id);
    this.treeEntries = [...res.entries];
    this.treeNodes = res.tree;
    this.treeLeafId = res.leafId;
    this.hasTreeCache = true;
    return res;
  }

  getEntries(): SessionEvent[] {
    return this.hasTreeCache ? [...this.treeEntries] : [...this.events];
  }

  getTree(): SessionTreeNode[] {
    if (this.hasTreeCache) return this.treeNodes;
    const normalized = normalizeEntries(this.events);
    return buildTree(normalized, normalized.at(-1)?.id ?? null);
  }

  getLeafId(): string | null {
    if (this.hasTreeCache) return this.treeLeafId;
    const last = this.events.at(-1);
    return typeof last?.id === "string" ? last.id : null;
  }

  getLeafEntry(): SessionEvent | undefined {
    const leafId = this.getLeafId();
    return leafId ? this.getEntry(leafId) : undefined;
  }

  getEntry(id: string): SessionEvent | undefined {
    const source = this.hasTreeCache ? this.treeEntries : this.events;
    return source.find((entry) => entry.id === id);
  }

  getActivePath(): SessionEvent[] {
    if (this.hasTreeCache) {
      return getActivePath(this.treeEntries, this.treeLeafId);
    }
    return [...this.events];
  }

  getChildren(parentId: string | null): SessionEvent[] {
    const source = this.hasTreeCache ? this.treeEntries : this.events;
    return getEntriesChildren(source, parentId);
  }

  getLabels(): Map<string, string> {
    const out = new Map<string, string>();
    const source = this.hasTreeCache ? this.treeEntries : this.events;
    for (const entry of source) {
      if (!isLabelEntry(entry)) continue;
      if (typeof entry.targetId !== "string" || !entry.targetId) continue;
      const label = typeof entry.label === "string" ? entry.label.trim() : "";
      if (!label) out.delete(entry.targetId);
      else out.set(entry.targetId, label);
    }
    return out;
  }

  getLabel(entryId: string): string | undefined {
    return this.getLabels().get(entryId);
  }

  resolveNavigationTarget(entryId: string): TreeNavigationTarget | undefined {
    const source = this.hasTreeCache ? this.treeEntries : this.events;
    return resolveTreeNavigationTarget(source, entryId, this.getLeafId());
  }

  collectBranchSummaryEntries(
    oldLeafId: string | null,
    newLeafId: string | null,
  ): { entries: SessionEvent[]; commonAncestorId: string | null } {
    const source = this.hasTreeCache ? this.treeEntries : this.events;
    return collectBranchSummaryEntries(source, oldLeafId, newLeafId);
  }

  getContextMessages(): Message[] {
    return contextMessagesFromEntries(this.getActivePath());
  }

  /** No-op compatibility hook for `AgentSession`; the daemon owns log appends. */
  appendMessage(_message: Message): void {
    // Server-authoritative: incoming messages arrive via SSE `session.event`.
  }

  /** No-op compatibility hook for `AgentSession`. */
  async flush(): Promise<void> {
    // Server persists durable session logs directly.
  }

  /** Incrementally apply a daemon SSE event targeting this session. */
  applyEvent(event: DaemonEvent): boolean {
    const targetSessionId = eventSessionId(event);
    if (targetSessionId !== undefined && targetSessionId !== this.state.id) {
      return false;
    }

    switch (event.type) {
      case "session.updated":
      case "session.created": {
        const data = event.data as DaemonEventPayloads["session.updated"];
        if (data?.session && data.session.id === this.state.id) {
          this.state = cloneSessionState(data.session);
          return true;
        }
        return false;
      }
      case "session.event": {
        const data = event.data as DaemonEventPayloads["session.event"];
        if (data?.event) {
          this.appendIncomingEvent(data.event);
          return true;
        }
        return false;
      }
      case "turn.started": {
        const data = event.data as DaemonEventPayloads["turn.started"];
        this.state.running = true;
        this.state.turnId = data.turnId;
        return true;
      }
      case "turn.completed": {
        const data = event.data as DaemonEventPayloads["turn.completed"];
        if (this.state.turnId === null || this.state.turnId === data.turnId) {
          this.state.running = false;
          this.state.turnId = null;
          this.state.phase = "idle";
        }
        return true;
      }
      case "approval.requested": {
        const data = event.data as DaemonEventPayloads["approval.requested"];
        if (!this.state.pending.approvals.some((item) => item.id === data.id)) {
          this.state.pending.approvals.push({
            id: data.id,
            turnId: data.turnId,
            request: { ...data.request },
          });
        }
        return true;
      }
      case "approval.resolved": {
        const data = event.data as DaemonEventPayloads["approval.resolved"];
        this.state.pending.approvals = this.state.pending.approvals.filter(
          (item) => item.id !== data.id,
        );
        if (data.decision === "trust-session") {
          this.state.approvals = { ...this.state.approvals, trusted: true };
        }
        return true;
      }
      case "question.requested": {
        const data = event.data as DaemonEventPayloads["question.requested"];
        if (!this.state.pending.questions.some((item) => item.id === data.id)) {
          this.state.pending.questions.push({
            id: data.id,
            turnId: data.turnId,
            questions: data.questions.map((q) => ({
              ...q,
              options: q.options.map((opt) => ({ ...opt })),
            })),
          });
        }
        return true;
      }
      case "question.resolved": {
        const data = event.data as DaemonEventPayloads["question.resolved"];
        this.state.pending.questions = this.state.pending.questions.filter(
          (item) => item.id !== data.id,
        );
        return true;
      }
      case "extension.ui.requested": {
        const data =
          event.data as DaemonEventPayloads["extension.ui.requested"];
        if (
          !this.state.pending.extensionUi.some((item) => item.id === data.id)
        ) {
          this.state.pending.extensionUi.push({
            id: data.id,
            kind: data.kind,
            title: data.title,
            ...(data.message !== undefined ? { message: data.message } : {}),
            ...(data.options !== undefined
              ? { options: [...data.options] }
              : {}),
            ...(data.placeholder !== undefined
              ? { placeholder: data.placeholder }
              : {}),
            ...(data.prefill !== undefined ? { prefill: data.prefill } : {}),
          });
        }
        return true;
      }
      case "extension.ui.resolved": {
        const data = event.data as DaemonEventPayloads["extension.ui.resolved"];
        this.state.pending.extensionUi = this.state.pending.extensionUi.filter(
          (item) => item.id !== data.id,
        );
        return true;
      }
      case "agent.event": {
        const data = event.data as DaemonEventPayloads["agent.event"];
        const agentEv = data?.event;
        if (!agentEv) return false;
        if (agentEv.type === "context_usage") {
          this.state.context = {
            used: agentEv.used,
            window: agentEv.window,
            tokens: agentEv.tokens,
            contextWindow: agentEv.contextWindow,
            percent: agentEv.percent,
          };
        } else if (agentEv.type === "goal_state") {
          this.state.goal = cloneGoal(agentEv.goal);
        } else if (agentEv.type === "model_switched") {
          this.state.provider = agentEv.provider;
          this.state.model = agentEv.model;
        } else if (agentEv.type === "phase_change") {
          this.state.phase = agentEv.to;
        }
        return true;
      }
      default:
        return false;
    }
  }
}

interface PendingTurnWaiter {
  turnId?: string;
  resolve: (data: TurnCompletedEventData) => void;
  reject: (error: Error) => void;
}

export interface RemoteRuntimeOptions {
  onEvent?: AgentEventListener<AgentEvent>;
  onEventListenerError?: (error: unknown, event: AgentEvent) => void;
}

const MAX_RECENT_COMPLETED_TURNS = 64;

export class RemoteRuntime {
  readonly events: AgentEventBus<AgentEvent>;

  private readonly client: AtomLiteClient;
  private session: RemoteSession;

  private providerId: string;
  private model: string;
  private workspace: string;
  private mode: "plan" | "yolo";
  private variantId: string;
  private codeMode: CodeModeSurface;
  private bashOnly: boolean;
  private persona: AgentPersona | undefined;
  private goal: GoalState | null;

  private contextUsed: number | undefined;
  private contextWindow: number | undefined;
  private cumulativeInput = 0;
  private cumulativeOutput = 0;
  private cumulativeCacheRead = 0;
  private cumulativeCacheWrite = 0;
  private cumulativeCost = 0;
  private latestCacheHitRate: number | undefined;
  private cumulativeCacheHitRate: number | undefined;

  private turnActive = false;
  private activeTurnId: string | null = null;
  private lastTurnId: string | null = null;
  private turnNumericId = 0;
  private phase: AgentTurnPhase = "idle";
  private step = 0;
  private modelCalls = 0;
  private toolCallsExecuted = 0;
  private turnStartedAt: number | null = null;
  private phaseStartedAt: number | null = null;
  private readonly activeToolCallIds = new Set<string>();
  private phaseDurations: Record<AgentTurnPhase, number> =
    createZeroPhaseDurations();
  private lastOutcome: TurnOutcome | undefined;
  private lastReason: string | undefined;
  private compactionInProgress = false;

  // Local mirror fields for compatibility methods.
  private tools: Tool[] = [];
  private variants: ModelVariant[] = [];
  private supportsVision: boolean | undefined;
  private steeringQueue: string[] | undefined;

  private readonly turnWaiters: PendingTurnWaiter[] = [];
  private readonly recentCompletedTurns = new Map<
    string,
    TurnCompletedEventData
  >();

  constructor(
    client: AtomLiteClient,
    session: RemoteSession,
    options: RemoteRuntimeOptions = {},
  ) {
    this.client = client;
    this.session = session;
    this.events = new AgentEventBus<AgentEvent>({
      primarySink: options.onEvent,
      onListenerError: options.onEventListenerError,
    });

    const initial = session.getState();
    this.providerId = initial.provider;
    this.model = initial.model;
    this.workspace = initial.workspace;
    this.mode = initial.mode;
    this.variantId = initial.variant;
    this.codeMode = initial.codeMode;
    this.bashOnly = initial.bashOnly;
    this.persona = initial.agent ? makeMirrorPersona(initial.agent) : undefined;
    this.goal = cloneGoal(initial.goal);

    this.syncFromState(initial);
    if (!initial.usage && session.events.length > 0) {
      this.restoreUsageFromEvents(session.events);
    }
  }

  getSession(): RemoteSession {
    return this.session;
  }

  setSession(session: RemoteSession): void {
    this.session = session;
    const state = session.getState();
    this.syncFromState(state);
    if (!state.usage && session.events.length > 0) {
      this.restoreUsageFromEvents(session.events);
    }
  }

  private syncFromState(state: SessionState): void {
    this.providerId = state.provider;
    this.model = state.model;
    this.workspace = state.workspace;
    this.mode = state.mode;
    this.variantId = state.variant;
    this.codeMode = state.codeMode;
    this.bashOnly = state.bashOnly;
    this.goal = cloneGoal(state.goal);

    if (state.agent === null) {
      this.persona = undefined;
    } else if (this.persona?.name !== state.agent) {
      this.persona = makeMirrorPersona(state.agent);
    }

    this.turnActive = state.running;
    this.activeTurnId = state.turnId;
    if (state.turnId) {
      this.lastTurnId = state.turnId;
    }
    if (state.phase !== undefined) {
      this.phase = state.phase;
    } else if (state.running && this.phase === "idle") {
      this.phase = "preparing";
    } else if (!state.running) {
      this.phase = "idle";
    }

    if (state.context) {
      if (state.context.used !== undefined) {
        this.contextUsed = state.context.used;
      } else if (typeof state.context.tokens === "number") {
        this.contextUsed = state.context.tokens;
      }
      if (state.context.window !== undefined) {
        this.contextWindow = state.context.window;
      } else if (typeof state.context.contextWindow === "number") {
        this.contextWindow = state.context.contextWindow;
      }
    }

    if (state.usage) {
      this.cumulativeInput = state.usage.input;
      this.cumulativeOutput = state.usage.output;
      this.cumulativeCacheRead = state.usage.cacheRead;
      this.cumulativeCacheWrite = state.usage.cacheWrite;
      this.cumulativeCost = state.usage.cost;
      if (state.usage.cacheHitRate !== undefined) {
        this.latestCacheHitRate = state.usage.cacheHitRate;
      }
      if (state.usage.cumulativeCacheHitRate !== undefined) {
        this.cumulativeCacheHitRate = state.usage.cumulativeCacheHitRate;
      }
    }
  }

  private applySessionState(next: SessionState): void {
    this.session.updateState(next);
    this.syncFromState(next);
  }

  private restoreUsageFromEvents(events: readonly SessionEvent[]): void {
    const totals = computeRestoredUsageTotals(events);
    this.cumulativeInput = totals.input;
    this.cumulativeOutput = totals.output;
    this.cumulativeCacheRead = totals.cacheRead;
    this.cumulativeCacheWrite = totals.cacheWrite;
    this.cumulativeCost = totals.cost;
    this.latestCacheHitRate = totals.latestCacheHitRate;
    this.cumulativeCacheHitRate = totals.cumulativeCacheHitRate;
    if (totals.contextUsed !== undefined) {
      this.contextUsed = totals.contextUsed;
    }
  }

  private recordCompletedTurn(data: TurnCompletedEventData): void {
    this.recentCompletedTurns.set(data.turnId, data);
    if (this.recentCompletedTurns.size > MAX_RECENT_COMPLETED_TURNS) {
      const oldestKey = this.recentCompletedTurns.keys().next().value;
      if (oldestKey !== undefined) {
        this.recentCompletedTurns.delete(oldestKey);
      }
    }
  }

  private takeCompletedTurn(
    turnId: string,
  ): TurnCompletedEventData | undefined {
    const found = this.recentCompletedTurns.get(turnId);
    if (found) {
      this.recentCompletedTurns.delete(turnId);
    }
    return found;
  }

  // ---------------------------------------------------------------------------
  // Event subscriptions & SSE feed ingestion
  // ---------------------------------------------------------------------------

  setEventSink(sink: AgentEventListener<AgentEvent> | undefined): void {
    this.events.setPrimarySink(sink);
  }

  subscribe(listener: AgentEventListener<AgentEvent>): () => void {
    return this.events.subscribe(listener);
  }

  on<K extends AgentEvent["type"]>(
    type: K,
    listener: (event: Extract<AgentEvent, { type: K }>) => void,
  ): () => void {
    return this.events.on(type, listener);
  }

  once<K extends AgentEvent["type"]>(
    type: K,
    listener: (event: Extract<AgentEvent, { type: K }>) => void,
  ): () => void {
    return this.events.once(type, listener);
  }

  /** Feed an incoming daemon SSE event into the runtime and mirrored session. */
  handleDaemonEvent(event: DaemonEvent): void {
    const sid = eventSessionId(event);
    if (sid !== undefined && sid !== this.session.id) {
      return;
    }

    this.session.applyEvent(event);

    switch (event.type) {
      case "session.updated":
      case "session.created": {
        const data = event.data as DaemonEventPayloads["session.updated"];
        if (data?.session && data.session.id === this.session.id) {
          this.syncFromState(data.session);
        }
        break;
      }

      case "turn.started": {
        const data = event.data as DaemonEventPayloads["turn.started"];
        const now = Date.now();
        this.turnActive = true;
        this.activeTurnId = data.turnId;
        this.lastTurnId = data.turnId;
        this.turnNumericId += 1;
        this.phase = "preparing";
        this.step = 0;
        this.modelCalls = 0;
        this.toolCallsExecuted = 0;
        this.turnStartedAt = now;
        this.phaseStartedAt = now;
        this.activeToolCallIds.clear();
        this.phaseDurations = createZeroPhaseDurations();
        this.lastOutcome = undefined;
        this.lastReason = undefined;
        this.events.setActiveTurnId(this.turnNumericId);

        // Bind the oldest queued waiter without an assigned turnId.
        const unbound = this.turnWaiters.find((w) => w.turnId === undefined);
        if (
          unbound &&
          !this.turnWaiters.some((w) => w.turnId === data.turnId)
        ) {
          unbound.turnId = data.turnId;
        }
        break;
      }

      case "turn.completed": {
        const data = event.data as DaemonEventPayloads["turn.completed"];
        this.compactionInProgress = false;
        if (this.activeTurnId === null || this.activeTurnId === data.turnId) {
          this.turnActive = false;
          this.activeTurnId = null;
          this.phase = "idle";
          this.phaseStartedAt = null;
          this.activeToolCallIds.clear();
        }
        this.lastTurnId = data.turnId;
        this.lastOutcome = mapDaemonOutcome(data.outcome);
        this.lastReason = data.error;

        const idx = this.turnWaiters.findIndex((w) => w.turnId === data.turnId);
        if (idx !== -1) {
          const [waiter] = this.turnWaiters.splice(idx, 1);
          waiter?.resolve(data);
        } else {
          this.recordCompletedTurn(data);
        }

        // If an abort or interruption drained the server queue, settle unbound waiters.
        if (data.outcome === "aborted" || data.outcome === "interrupted") {
          for (let i = this.turnWaiters.length - 1; i >= 0; i--) {
            if (this.turnWaiters[i]?.turnId === undefined) {
              const [unbound] = this.turnWaiters.splice(i, 1);
              unbound?.resolve(data);
            }
          }
        }
        break;
      }

      case "agent.event": {
        const data = event.data as DaemonEventPayloads["agent.event"];
        const agentEv = data?.event;
        if (!agentEv) break;
        this.applyAgentEventState(agentEv);
        this.events.emit(agentEv);
        break;
      }

      default:
        break;
    }
  }

  private applyAgentEventState(ev: AgentEvent): void {
    switch (ev.type) {
      case "phase_change":
        this.phaseDurations[ev.from] =
          (this.phaseDurations[ev.from] ?? 0) + ev.previousPhaseDurationMs;
        this.phase = ev.to;
        this.step = ev.step;
        this.phaseStartedAt = ev.to === "idle" ? null : Date.now();
        if (ev.to === "streaming_model" && ev.from !== "streaming_model") {
          this.modelCalls += 1;
        }
        break;
      case "step_start":
        this.step = ev.step;
        break;
      case "execution_progress":
        if (ev.status === "started") {
          this.activeToolCallIds.add(ev.toolCallId);
        } else if (this.activeToolCallIds.delete(ev.toolCallId)) {
          this.toolCallsExecuted += 1;
        }
        break;
      case "tool_call":
        this.activeToolCallIds.add(ev.id);
        break;
      case "tool_result":
        if (this.activeToolCallIds.delete(ev.toolCallId)) {
          this.toolCallsExecuted += 1;
        }
        break;
      case "context_compaction_started":
        this.compactionInProgress = true;
        break;
      case "context_compaction_failed":
      case "compaction_continuation":
        this.compactionInProgress = false;
        break;
      case "context_usage":
        if (ev.used !== undefined) {
          this.contextUsed = ev.used;
        } else if (ev.tokens !== undefined) {
          this.contextUsed = ev.tokens ?? undefined;
        }
        if (ev.window !== undefined) {
          this.contextWindow = ev.window;
        } else if (ev.contextWindow !== undefined) {
          this.contextWindow = ev.contextWindow ?? undefined;
        }
        break;
      case "usage": {
        const stepInput = ev.input ?? 0;
        const stepOutput = ev.output ?? 0;
        const stepCacheRead = ev.cacheRead ?? 0;
        const stepCacheWrite = ev.cacheWrite ?? 0;
        const promptTokens = stepInput + stepCacheRead + stepCacheWrite;
        const used = promptTokens + stepOutput;
        if (used > 0) {
          this.contextUsed = used;
          this.cumulativeInput += stepInput;
          this.cumulativeOutput += stepOutput;
          this.cumulativeCacheRead += stepCacheRead;
          this.cumulativeCacheWrite += stepCacheWrite;
          if (typeof ev.cost === "number") {
            this.cumulativeCost += ev.cost;
          }
          if (promptTokens > 0) {
            this.latestCacheHitRate = (stepCacheRead / promptTokens) * 100;
          }
          const cumulativePrompt =
            this.cumulativeInput +
            this.cumulativeCacheRead +
            this.cumulativeCacheWrite;
          if (cumulativePrompt > 0) {
            this.cumulativeCacheHitRate =
              (this.cumulativeCacheRead / cumulativePrompt) * 100;
          }
        }
        break;
      }
      case "goal_state":
        this.goal = cloneGoal(ev.goal);
        break;
      case "model_switched":
        this.providerId = ev.provider;
        this.model = ev.model;
        this.contextUsed = undefined;
        break;
      default:
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Turn execution & side-channel generation
  // ---------------------------------------------------------------------------

  async runAgentTurn(
    prompt: string,
    session?: AgentSession,
    signal?: AbortSignal,
    _options?: RunAgentTurnOptions,
  ): Promise<string> {
    if (signal?.aborted) {
      throw new Error("USER_CANCELLED");
    }

    const sessionId = session?.id ?? this.session.id;
    let abortTriggered = false;
    let stopSent = false;

    const triggerStop = () => {
      abortTriggered = true;
      if (stopSent) return;
      stopSent = true;
      void this.client.stop(sessionId).catch(() => {});
    };

    const onAbort = () => {
      triggerStop();
    };

    let waiter: PendingTurnWaiter | undefined;
    let listening = false;
    try {
      if (signal) {
        if (signal.aborted) {
          throw new Error("USER_CANCELLED");
        }
        signal.addEventListener("abort", onAbort, { once: true });
        listening = true;
      }

      const accepted = await this.client.input(sessionId, prompt, {
        steer: false,
      });

      let completed: TurnCompletedEventData;
      if (accepted.turnId) {
        const already = this.takeCompletedTurn(accepted.turnId);
        if (already) {
          if (signal?.aborted) {
            abortTriggered = true;
          }
          completed = already;
        } else {
          if (!accepted.queued && !this.turnActive) {
            this.turnActive = true;
            this.activeTurnId = accepted.turnId;
            this.lastTurnId = accepted.turnId;
          }
          if (signal?.aborted) {
            triggerStop();
          }
          completed = await new Promise<TurnCompletedEventData>(
            (resolve, reject) => {
              waiter = { turnId: accepted.turnId, resolve, reject };
              this.turnWaiters.push(waiter);
            },
          );
        }
      } else {
        if (signal?.aborted) {
          triggerStop();
        }
        completed = await new Promise<TurnCompletedEventData>(
          (resolve, reject) => {
            waiter = { turnId: undefined, resolve, reject };
            this.turnWaiters.push(waiter);
          },
        );
      }

      if (abortTriggered || completed.outcome === "aborted") {
        throw new Error("USER_CANCELLED");
      }
      if (completed.outcome === "error") {
        throw new Error(completed.error ?? "turn failed");
      }
      if (completed.outcome === "interrupted") {
        throw new Error(completed.error ?? "turn interrupted");
      }
      return completed.result ?? "";
    } finally {
      if (listening && signal) {
        signal.removeEventListener("abort", onAbort);
      }
      if (waiter) {
        const idx = this.turnWaiters.indexOf(waiter);
        if (idx !== -1) this.turnWaiters.splice(idx, 1);
      }
    }
  }

  async generate(
    prompt: string,
    session?: AgentSession,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) {
      throw new Error("USER_CANCELLED");
    }
    const sessionId = session?.id ?? this.session.id;
    try {
      return await this.client.btw(sessionId, prompt, { signal });
    } catch (err) {
      if (signal?.aborted) {
        throw new Error("USER_CANCELLED");
      }
      throw err;
    }
  }

  async steer(
    text: string,
    _source: SteeringSource = "user",
  ): Promise<{ queued: boolean; turnId?: string }> {
    return this.client.input(this.session.id, text, { steer: true });
  }

  async stop(): Promise<{ stopped: boolean }> {
    return this.client.stop(this.session.id);
  }

  // ---------------------------------------------------------------------------
  // Goal methods
  // ---------------------------------------------------------------------------

  getGoal(): GoalState | null {
    return cloneGoal(this.goal);
  }

  getGoalHistory(): GoalHistoryEntry[] {
    return this.session.goalHistory;
  }

  async setGoal(
    statement: string,
    _session?: unknown,
    opts?: {
      criteria?: (string | GoalCriterionInput)[];
      constraints?: string;
      draft?: boolean;
    },
  ): Promise<GoalState | null> {
    const res = await this.client.goal(this.session.id, {
      action: "set",
      statement,
      ...(opts?.criteria ? { criteria: opts.criteria } : {}),
      ...(opts?.constraints !== undefined
        ? { constraints: opts.constraints }
        : {}),
      ...(opts?.draft ? { draft: true } : {}),
    });
    this.applySessionState(res.session);
    return this.getGoal();
  }

  async startGoal(_session?: unknown): Promise<GoalState | null> {
    const res = await this.client.goal(this.session.id, { action: "start" });
    this.applySessionState(res.session);
    return this.getGoal();
  }

  async setGoalCriteria(
    criteria: (string | GoalCriterionInput)[],
    _session?: unknown,
  ): Promise<GoalState | null> {
    const res = await this.client.goal(this.session.id, {
      action: "criteria",
      criteria,
    });
    this.applySessionState(res.session);
    return this.getGoal();
  }

  async addGoalCriterion(
    criterion: string | GoalCriterionInput,
    _session?: unknown,
  ): Promise<GoalState | null> {
    const res = await this.client.goal(this.session.id, {
      action: "add_criterion",
      criterion,
    });
    this.applySessionState(res.session);
    return this.getGoal();
  }

  async removeGoalCriterion(
    criterionId: string,
    _session?: unknown,
  ): Promise<GoalState | null> {
    const res = await this.client.goal(this.session.id, {
      action: "remove_criterion",
      criterionId,
    });
    this.applySessionState(res.session);
    return this.getGoal();
  }

  async verifyGoal(_session?: unknown) {
    const res = await this.client.goal(this.session.id, { action: "verify" });
    this.applySessionState(res.session);
    return res.verification;
  }

  async setGoalConstraints(
    constraints: string,
    _session?: unknown,
  ): Promise<GoalState | null> {
    const res = await this.client.goal(this.session.id, {
      action: "constraints",
      constraints,
    });
    this.applySessionState(res.session);
    return this.getGoal();
  }

  async pauseGoal(_session?: unknown): Promise<GoalState | null> {
    const res = await this.client.goal(this.session.id, { action: "pause" });
    this.applySessionState(res.session);
    return this.getGoal();
  }

  async resumeGoal(_session?: unknown): Promise<GoalState | null> {
    const res = await this.client.goal(this.session.id, { action: "resume" });
    this.applySessionState(res.session);
    return this.getGoal();
  }

  async clearGoal(_session?: unknown): Promise<void> {
    const res = await this.client.goal(this.session.id, { action: "clear" });
    this.applySessionState(res.session);
  }

  async completeGoal(
    evidence?: string,
    _session?: unknown,
    opts?: { force?: boolean },
  ): Promise<{ ok: boolean; unmet: string[]; goal: GoalState | null }> {
    const res = await this.client.goal(this.session.id, {
      action: "complete",
      ...(evidence !== undefined ? { evidence } : {}),
      ...(opts?.force !== undefined ? { force: opts.force } : {}),
    });
    this.applySessionState(res.session);
    const goal = this.getGoal();
    const ok = goal?.status === "complete";
    const unmet = ok ? [] : checkGoalCompletion(goal, evidence).unmet;
    return { ok, unmet, goal };
  }

  // ---------------------------------------------------------------------------
  // Session configuration & compaction controls
  // ---------------------------------------------------------------------------

  getPersona(): AgentPersona | undefined {
    const agentName = this.session.agent;
    if (agentName === null) {
      return undefined;
    }
    if (!this.persona || this.persona.name !== agentName) {
      this.persona = makeMirrorPersona(agentName);
    }
    return this.persona;
  }

  async setPersona(
    persona: AgentPersona | string | null | undefined,
  ): Promise<SessionState> {
    const prev = this.persona;
    const name =
      persona === null || persona === undefined
        ? null
        : typeof persona === "string"
          ? persona
          : persona.name;
    this.persona =
      name === null
        ? undefined
        : typeof persona === "string"
          ? makeMirrorPersona(persona)
          : (persona as AgentPersona);
    try {
      const next = await this.client.setAgent(this.session.id, name);
      this.applySessionState(next);
      return next;
    } catch (err) {
      this.persona = prev;
      throw err;
    }
  }

  getMode(): "plan" | "yolo" {
    return this.mode;
  }

  async setMode(mode: "plan" | "yolo"): Promise<SessionState> {
    const prev = this.mode;
    this.mode = mode;
    try {
      const next = await this.client.setMode(this.session.id, mode);
      this.applySessionState(next);
      return next;
    } catch (err) {
      this.mode = prev;
      throw err;
    }
  }

  getVariant(): string {
    return this.variantId;
  }

  async setVariant(variant: string): Promise<SessionState> {
    const prev = this.variantId;
    this.variantId = variant;
    try {
      const next = await this.client.setVariant(this.session.id, variant);
      this.applySessionState(next);
      return next;
    } catch (err) {
      this.variantId = prev;
      throw err;
    }
  }

  codeModeSurface(): CodeModeSurface {
    return this.codeMode;
  }

  async setCodeModeMode(mode: CodeModeSurface): Promise<SessionState> {
    const prev = this.codeMode;
    this.codeMode = mode;
    try {
      const next = await this.client.setCodeMode(this.session.id, mode);
      this.applySessionState(next);
      return next;
    } catch (err) {
      this.codeMode = prev;
      throw err;
    }
  }

  async switchModel(
    provider: string | { id: string; model?: string },
    model?: string,
  ): Promise<SessionState> {
    const providerId = typeof provider === "string" ? provider : provider.id;
    const modelId =
      model ??
      (typeof provider === "string"
        ? this.model
        : (provider.model ?? this.model));
    const next = await this.client.setModel(
      this.session.id,
      providerId,
      modelId,
    );
    this.contextUsed = undefined;
    this.applySessionState(next);
    return next;
  }

  getBashOnly(): boolean {
    return this.bashOnly;
  }

  async setBashOnly(enabled: boolean): Promise<SessionState> {
    const prev = this.bashOnly;
    this.bashOnly = enabled;
    try {
      const next = await this.client.setBashOnly(this.session.id, enabled);
      this.applySessionState(next);
      return next;
    } catch (err) {
      this.bashOnly = prev;
      throw err;
    }
  }

  async compactSession(
    session?: AgentSession,
    focus?: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const sessionId = session?.id ?? this.session.id;
    this.compactionInProgress = true;
    try {
      const res = await this.client.compact(sessionId, focus, { signal });
      if (sessionId === this.session.id) {
        if (res.summary) {
          this.contextUsed = undefined;
        }
        this.applySessionState(res.session);
      }
      return res.summary ?? null;
    } finally {
      this.compactionInProgress = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Usage & turn state inspection
  // ---------------------------------------------------------------------------

  getContextUsage(): ContextUsage {
    const used = this.contextUsed;
    const window = this.contextWindow;
    const tokens = used ?? null;
    const contextWindow = window ?? null;
    const percent =
      typeof used === "number" && typeof window === "number" && window > 0
        ? (used / window) * 100
        : null;
    return { used, window, tokens, contextWindow, percent };
  }

  getCumulativeUsage(): {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
    cacheHitRate: number | undefined;
    cumulativeCacheHitRate: number | undefined;
  } {
    return {
      input: this.cumulativeInput,
      output: this.cumulativeOutput,
      cacheRead: this.cumulativeCacheRead,
      cacheWrite: this.cumulativeCacheWrite,
      cost: this.cumulativeCost,
      cacheHitRate: this.latestCacheHitRate,
      cumulativeCacheHitRate: this.cumulativeCacheHitRate,
    };
  }

  getTurnState(): TurnStateSnapshot {
    return Object.freeze({
      turnId: this.turnNumericId,
      requestId: this.activeTurnId ?? this.lastTurnId ?? "",
      phase: this.phase,
      step: this.step,
      modelCalls: this.modelCalls,
      toolCallsExecuted: this.toolCallsExecuted,
      startedAt: this.turnStartedAt,
      phaseStartedAt: this.phaseStartedAt,
      activeToolCallIds: Object.freeze([...this.activeToolCallIds]),
      phaseDurationsMs: Object.freeze({ ...this.phaseDurations }),
      ...(this.lastOutcome !== undefined ? { outcome: this.lastOutcome } : {}),
      ...(this.lastReason !== undefined ? { reason: this.lastReason } : {}),
    });
  }

  isTurnActive(): boolean {
    return this.turnActive;
  }

  isCompactionInProgress(): boolean {
    return this.compactionInProgress;
  }

  // ---------------------------------------------------------------------------
  // Safe mirror / no-op compatibility methods
  // ---------------------------------------------------------------------------

  restoreSessionState(session?: unknown): void {
    if (session instanceof RemoteSession) {
      this.setSession(session);
      return;
    }
    const events = (session as { events?: unknown } | undefined)?.events;
    if (Array.isArray(events)) {
      this.restoreUsageFromEvents(events as SessionEvent[]);
    }
  }

  resetSessionState(_session?: unknown): void {
    this.goal = null;
  }

  resetContextUsage(): void {
    this.contextUsed = undefined;
    this.cumulativeInput = 0;
    this.cumulativeOutput = 0;
    this.cumulativeCacheRead = 0;
    this.cumulativeCacheWrite = 0;
    this.cumulativeCost = 0;
    this.latestCacheHitRate = undefined;
    this.cumulativeCacheHitRate = undefined;
  }

  invalidateContextCaches(): void {
    // Managed server-side by the daemon.
  }

  setTools(tools: Tool[]): void {
    this.tools = [...tools];
  }

  getTools(): Tool[] {
    return [...this.tools];
  }

  setWorkspace(workspace: string): void {
    this.workspace = workspace;
    this.session.workspace = workspace;
  }

  setVariants(variants: ModelVariant[]): void {
    this.variants = [...variants];
  }

  setContextWindow(window: number | undefined): void {
    this.contextWindow =
      typeof window === "number" && Number.isFinite(window) && window > 0
        ? Math.floor(window)
        : undefined;
  }

  setSupportsVision(value: boolean | undefined): void {
    this.supportsVision = value;
  }

  setSteeringQueue(queue: string[]): void {
    this.steeringQueue = queue;
  }

  dispose(): void {
    const waiters = this.turnWaiters.splice(0, this.turnWaiters.length);
    for (const waiter of waiters) {
      waiter.reject(new Error("RemoteRuntime disposed"));
    }
    this.recentCompletedTurns.clear();
    this.events.clear();
  }
}
