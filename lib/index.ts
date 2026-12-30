// Stage-1 public surface: storage, executor transport and supervisor core runtime.
import { applyRiaPlugin } from './bootstrap.ts'

export * from './storage/types.ts'
export * from './storage/rules.ts'
export * from './storage/reducers.ts'
export * from './storage/storage.ts'
export * from './storage/state-config.ts'
export * from './storage/daily-logs.ts'
export * from './storage/sqlite/db.ts'

export * from './executor/registry.ts'
export * from './executor/dsh/index.ts'
export * from './executor/acp/index.ts'
export type {
  ExecutorDriverKind,
  WorkspaceLocator,
  ExecutorCapabilities,
  BackgroundWorkRef,
  SessionSnapshot,
  DispatchPayload,
  InteractionResolution,
  NativeInteractionOutcome,
  InteractionDecision,
  InteractionTimeout,
  InteractionQuestion,
  InteractionAbortReason,
  ExecutorInteractionRequest,
  InputOrigin,
  TurnStopReason,
  ExecutorEvent,
  ProbeResult,
  SteerOptions,
  CancelOptions,
  ArchiveOptions,
  ExecutorDriver,
  ModelRef as ExecutorModelRef,
  SandboxMode as ExecutorSandboxMode,
} from './executor/types.ts'

export * from './supervisor/ports.ts'
export * from './supervisor/judge/gate-types.ts'
export * from './supervisor/judge/hard-gates.ts'
export * from './supervisor/judge/llm-client.ts'
export * from './supervisor/judge/llm-judge.ts'
export * from './supervisor/judge/prompts.ts'
export * from './supervisor/judge/reference-catalog.ts'
export {
  createRegistryResolveEnvironment,
  gateIntent,
  resolveForwardIntent,
  resolveIntent,
  resolveMemoryIntent,
  resolvePlanIntent,
  resolveQueryIntent,
  resolveRespondIntent,
  resolveScopeIntent,
  resolveSessionIntent,
  resolveStopIntent,
  resolveTicketsIntent,
  toolNameOf,
} from './supervisor/judge/resolve-intent.ts'
export type {
  GateAndResolveInput,
  RegistryResolveEnvironmentOptions,
  ResolveForwardInput,
  ResolveIntentBase,
  ResolveIntentInput,
  ResolveMemoryInput,
  ResolvePlanInput,
  ResolveQueryInput,
  ResolveRespondInput,
  ResolveScopeInput,
  ResolveSessionInput,
  ResolveStopInput,
  ResolveTicketsInput,
} from './supervisor/judge/resolve-intent.ts'
export * from './supervisor/runtime/locks.ts'
export * from './supervisor/judge/resolve-executor.ts'
export * from './supervisor/runtime/brief-builder.ts'
export * from './supervisor/runtime/live-decision-slot.ts'
export * from './supervisor/runtime/observed-slot.ts'
export * from './supervisor/runtime/ticket-dispatcher.ts'
export * from './supervisor/runtime/ticket-reconciler.ts'
export * from './supervisor/runtime/restart-notice.ts'
export * from './supervisor/runtime/ticket-engine.ts'
export * from './supervisor/runtime/plan-trigger-engine.ts'
export * from './supervisor/runtime/workspace-syncer.ts'
export * from './supervisor/runtime/inspector-lifecycle.ts'
export * from './supervisor/runtime/query-service.ts'
export * from './supervisor/runtime/scope-coordinator.ts'
export * from './supervisor/runtime/plan-coordinator.ts'
export * from './supervisor/runtime/session-ops-coordinator.ts'
export * from './supervisor/runtime/cognition-coordinator.ts'
export * from './supervisor/runtime/recon-manager.ts'
export * from './supervisor/inspector/index.ts'
export * from './supervisor/runtime/supervisor-service.ts'
export * from './supervisor/runtime/core-runtime.ts'
export * from './chat/index.ts'
export * from './channels/index.ts'
export * from './control-http.ts'
export * from './bootstrap.ts'

export const name = 'dsh-ria'
export const inject = ['webServer', 'sessionController', 'sessions', 'agents', 'llm', 'workspaceRegistry'] as const

export function apply(ctx: import('./bootstrap.ts').RiaPluginContext, config: import('./bootstrap.ts').RiaPluginConfig = {}) {
  return applyRiaPlugin(ctx, config)
}
