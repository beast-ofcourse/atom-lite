// Public library entry point.
export { AgentRuntime } from "./agent/loop.js";
export type {
  AgentEvent,
  AgentRuntimeOptions,
  AgentSession,
  AgentTurnStream,
  ContextUsage,
  RunAgentTurnOptions,
  StreamAgentTurnOptions,
  TurnStepTiming,
  TurnTiming,
} from "./agent/types.js";
export {
  AgentEventBus,
  AsyncEventChannel,
  DEFAULT_DELTA_EVENT_TYPES,
  isDeltaAgentEvent,
} from "./agent/event-bus.js";
export type {
  AgentEventBusOptions,
  AgentEventEnvelope,
  AgentEventEnvelopeListener,
  AgentEventListener,
  AsyncEventChannelOptions,
} from "./agent/event-bus.js";
export {
  InvalidTurnTransitionError,
  TurnCommandInbox,
  TurnConcurrencyError,
  TurnSingleFlightGuard,
  TurnStateMachine,
  VALID_TURN_TRANSITIONS,
} from "./agent/state-machine.js";
export type {
  AgentTurnPhase,
  SteeringMessage,
  SteeringSource,
  TurnOutcome,
  TurnPhaseTransition,
  TurnStateSnapshot,
} from "./agent/state-machine.js";
export {
  LoopGuard,
  StopGateTracker,
  canonicalizeToolCalls,
  repairDanglingToolCalls,
  stopGateEvidence,
  truncateToolOutput,
} from "./agent/guards.js";
export type {
  LoopGuardDecision,
  LoopGuardKind,
  LoopGuardOptions,
  StopGateDecision,
  StopGateFailure,
  StopGateOptions,
} from "./agent/guards.js";
export { GoalGateController } from "./agent/goal-gate.js";
export { ToolCatalog } from "./agent/tool-catalog.js";
export { loadConfig } from "./config/load.js";
export type { Config } from "./config/schema.js";
export { FakeProvider } from "./providers/fake.js";
export { OpenAICompatibleAdapter } from "./providers/openai-compatible.js";
export { createProvider } from "./providers/factory.js";
export { InMemoryProviderRegistry } from "./providers/registry.js";
export { InMemorySession } from "./sessions/store.js";
export * from "./sessions/store.js";
export * from "./sessions/tree.js";
export * from "./sessions/branch-summary.js";
export * from "./extensions/session-manager.js";
export * from "./extensions/compatibility-error.js";
export * from "./sessions/events.js";
export * from "./sessions/recovery.js";
export { OllamaAdapter, OllamaProvider } from "./providers/ollama.js";
export { GeminiAdapter } from "./providers/gemini.js";
export { InMemoryToolRegistry } from "./tools/registry.js";
export * from "./mcp/index.js";
export * from "./types.js";
export {
  GoalStore,
  checkGoalCompletion,
  criterionSatisfied,
  GOAL_STATUSES,
} from "./runtime/goal.js";
export type {
  GoalState,
  GoalStatus,
  GoalReviewState,
  GoalReviewStateName,
  GoalReviewVerdict,
} from "./runtime/goal.js";
export {
  parseGoalVerdict,
  validateGoalVerdict,
  computeWorkFingerprint,
} from "./runtime/goal-review.js";
export type {
  GoalCriterionVerdict,
  GoalFinding,
  ValidatedGoalVerdict,
  GoalReviewPacket,
  GoalReviewerSpawner,
} from "./runtime/goal-review.js";
