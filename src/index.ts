// Public library entry point.
export { AgentRuntime } from "./agent/loop.js";
export type { AgentRuntimeOptions } from "./agent/types.js";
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
export { TodoStore } from "./runtime/todos.js";
export type { TodoItem, TodoInput } from "./runtime/todos.js";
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
