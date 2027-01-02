// @pure-agent/core — the kernel: one loop, a handful of tools, an executor seam, an append-only log.
// Models are @pure-agent/ai's business; only the types this package's own API uses are re-exported here.
// A new public name is added here by hand. check-leftovers finds one that nothing uses; nothing warns when one that is used in src
// is missing here.
export { Agent, defaultSystemPrompt } from "./agent.js";
export { DEFAULT_MODEL } from "@pure-agent/ai";
export { joinBackgrounds, type Background, type BackgroundReport } from "./background.js";
export { Channel } from "./channel.js";
export { commandHook, type CommandHookSpec } from "./command-hook.js";
export {
  COMPACTION_LIMITS,
  keepFor,
  outputCap,
  reserveFor,
  type CompactionOptions,
  type CompactionRecord,
  type CompactionTrigger,
  type ContextUsage,
} from "./compaction.js";
export {
  formatCatalog,
  toolCallTool,
  toolSearchTool,
  type CatalogRecord,
  type DeferredEntry,
  type DeferredTools,
} from "./deferred.js";
export { defaultHookShell, hookProblem } from "./hook-shell.js";
export { HOOK_EVENTS, HOOK_LIMITS, type Hook, type HookEvent, type HookInput, type HookRecord, type HookResult } from "./hooks.js";
export { findShell, type Shell } from "./find-shell.js";
export { LocalExecutor, type LocalExecutorOptions, envWithoutKeys } from "./local.js";
export {
  agentsMd,
  renderInstructions,
  type AgentsMdOptions,
  type InstructionFile,
  type InstructionLoader,
  type Instructions,
  type InstructionsRecord,
} from "./instructions.js";
export { apply, fold, fromJSONL, outputText, toJSONL } from "./log.js";
export type { AgentOptions, StreamOptions } from "./options.js";
export { formatSkills, skillBody, skillBudgetChars, skillText, skillTool, type Skill } from "./skills.js";
export { findProgram, pathOnlyEnv, type ProgramOptions, resolveProgram } from "./programs.js";
export { BackgroundCommands, type BackgroundCommandsOptions } from "./shell/background-commands.js";
export type { CommandInfo, StoppedBy } from "./shell/command.js";
export { foregroundTools } from "./shell/tools.js";
export {
  allTools,
  coreTools,
  edit,
  editsOf,
  glob,
  grep,
  ls,
  read,
  readOnlyTools,
  shell,
  toolsByName,
  write,
  type Replacement,
} from "./tools/index.js";
export { globMatcher, matchesGlob } from "./tools/glob-match.js";
export { pathOf, relPath, truncate, walk, type WalkSkips } from "./tools/util.js";
export {
  ToolError,
  type AgentEvent,
  type Answer,
  type AsideResult,
  type AskUser,
  type CanUseTool,
  type ChildStop,
  type Content,
  type ContentBlock,
  type ContentBlockParam,
  type DirEntry,
  type Effort,
  type Envelope,
  type ExecOptions,
  type ExecResult,
  type Executor,
  type ImageBlock,
  type Input,
  type JSONSchema,
  type LiveEvent,
  type LogEvent,
  type Message,
  type MessageParam,
  type ModelEvent,
  type ModelMessage,
  type ModelResponse,
  type Permission,
  type Provider,
  type Question,
  type Run,
  type RunResult,
  type StopReason,
  type TextBlock,
  type Tool,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolOutput,
  type Usage,
  type UsageOrigin,
} from "./types.js";
export { addUsage, emptyUsage, spentBy, usageOf } from "./usage.js";
export { checkSchema, validate } from "./validate.js";
