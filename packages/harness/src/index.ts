// pure-harness — what you need to build an agent, from one import. This list is the supported interface: every name
// here is a promise to the people who build on it, so a name is added on purpose and never by `export *`. The code
// lives in @pure-agent/core (the loop, tools, hooks, the log) and @pure-agent/ai (model APIs).

// The agent, and what a run takes and gives.
export { Agent } from "@pure-agent/core";
export type {
  AgentEvent,
  AgentOptions,
  AsideResult,
  Envelope,
  Input,
  LiveEvent,
  LogEvent,
  Run,
  RunResult,
  StopReason,
  StreamOptions,
} from "@pure-agent/core";

// Models.
export {
  AnthropicProvider,
  ChatProvider,
  ContextOverflowError,
  createProvider,
  DEFAULT_MODELS,
  ProviderError,
  ResponsesProvider,
} from "@pure-agent/ai";
export type {
  AnthropicProviderOptions,
  BuiltinProvider,
  ChatProviderOptions,
  CustomProviders,
  ModelEvent,
  ModelInfo,
  ModelMessage,
  ModelRequest,
  Provider,
  ProviderName,
  ResponsesProviderOptions,
  SampleContext,
} from "@pure-agent/ai";
export type { Content, ContentBlock, Effort, ImageBlock, JSONSchema, Message, TextBlock, ToolDefinition, Usage } from "@pure-agent/ai";

// Tools: the built-in ones, sets of them, and what your own needs.
export { allTools, coreTools, edit, glob, grep, ls, outputText, read, readOnlyTools, shell, ToolError, write } from "@pure-agent/core";
export type { Permission, Tool, ToolContext, ToolOutput } from "@pure-agent/core";

// Who decides: approvals, questions to the user, hooks.
export { commandHook } from "@pure-agent/core";
export type { Answer, AskUser, CanUseTool, CommandHookSpec, Hook, HookEvent, HookInput, HookResult, Question, ToolCall } from "@pure-agent/core";

// Where tools act.
export { LocalExecutor } from "@pure-agent/core";
export type { DirEntry, ExecOptions, ExecResult, Executor, LocalExecutorOptions } from "@pure-agent/core";

// What the agent knows: a project's instruction files, skills, tools found on demand, work beside its turns, compaction.
export { agentsMd } from "@pure-agent/core";
export type {
  AgentsMdOptions,
  Background,
  BackgroundReport,
  CompactionOptions,
  CompactionRecord,
  ContextUsage,
  DeferredEntry,
  DeferredTools,
  InstructionFile,
  InstructionLoader,
  Instructions,
  Skill,
} from "@pure-agent/core";

// Saving a conversation and picking it up again.
export { fromJSONL, toJSONL } from "@pure-agent/core";
