/**
 * Compatibility decision helpers live in judge/ so pure resolver code can share
 * them without importing runtime orchestration. runtime/ re-exports for callers.
 */
export { executorCompatibilityIssue, executorImageIssue } from '../judge/compat.ts'
