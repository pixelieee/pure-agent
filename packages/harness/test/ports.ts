// Compiled by harness.test.mjs, never run: each thing a user of pure-harness may write themselves, using only the
// types it exports. A type that is missing or no longer fits fails the build of this file.
import {
  Agent,
  agentsMd,
  commandHook,
  ContextOverflowError,
  createProvider,
  LocalExecutor,
  type AgentOptions,
  type AgentsMdOptions,
  type Answer,
  type AskUser,
  type Background,
  type BackgroundReport,
  type CanUseTool,
  type CommandHookSpec,
  type DeferredEntry,
  type DeferredTools,
  type DirEntry,
  type Envelope,
  type ExecOptions,
  type ExecResult,
  type Executor,
  type Hook,
  type ImageBlock,
  type InstructionLoader,
  type LocalExecutorOptions,
  type ModelEvent,
  type ModelInfo,
  type ModelMessage,
  type ModelRequest,
  type Provider,
  type ProviderName,
  type Question,
  type RunResult,
  type SampleContext,
  type Skill,
  type TextBlock,
  type Tool,
  type ToolContext,
  type ToolOutput,
} from "../dist/index.js";

class MyProvider implements Provider {
  readonly name = "mine";
  async sample(request: ModelRequest, ctx: SampleContext): Promise<ModelMessage> {
    if (request.messages.length > 1000) throw new ContextOverflowError(this.name, "too long", { limit: 1000 });
    const event: ModelEvent = { type: "text", delta: "hi" };
    ctx.emit(event);
    const content: TextBlock[] = [{ type: "text", text: "hi" }];
    const usage = { input_tokens: 1, output_tokens: 1 };
    return { id: "1", type: "message", role: "assistant", model: request.model, content, stop_reason: "end_turn", usage };
  }
  async listModels(_signal?: AbortSignal): Promise<ModelInfo[]> {
    return [];
  }
}

class MyExecutor implements Executor {
  readonly cwd = "/work";
  readonly platform = "posix";
  readonly shell = "bash";
  async exec(_command: string, _opts?: ExecOptions): Promise<ExecResult> {
    return { stdout: "", stderr: "", exitCode: 0 };
  }
  async resolve(path: string): Promise<string> {
    return path;
  }
  async readFile(_path: string): Promise<string> {
    return "";
  }
  async writeFile(_path: string, _content: string): Promise<void> {}
  async list(_path: string): Promise<DirEntry[]> {
    return [{ name: "a", dir: false }];
  }
  async exists(_path: string): Promise<boolean> {
    return true;
  }
}

const tool: Tool<{ url: string }> = {
  name: "screenshot",
  description: "A picture of a page.",
  permission: "read",
  inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
  async run({ url }, ctx: ToolContext): Promise<ToolOutput> {
    const answer: Answer | undefined = await ctx.ask?.([{ question: `Open ${url}?` }]);
    const image: ImageBlock = { type: "image", source: { type: "base64", media_type: "image/png", data: "" } };
    return answer && "dismissed" in answer ? "not opened" : [image];
  },
};

const entry: DeferredEntry = { name: tool.name, description: tool.description };
const deferred: DeferredTools = { list: () => [entry], get: () => tool };
const canUseTool: CanUseTool = (call, t) => (t.permission === "write" ? "ask" : { deny: `no ${call.name}` });
const askUser: AskUser = (questions: Question[]) => ({ answers: questions.map(() => ["yes"]) });
const spec: CommandHookSpec = { command: "npm run lint" };
const hooks: Hook[] = [
  { event: "PreToolUse", matcher: "shell", run: ({ call }) => (call ? { block: "no" } : undefined) },
  { event: "PostToolUse", run: commandHook(spec) },
];
const md: AgentsMdOptions = {};
const instructions: InstructionLoader = agentsMd(md);
const skills: Skill[] = [{ name: "notes", description: "Write notes", dir: "/skills/notes" }];
const report: BackgroundReport = { content: "done" };
const background: Background = { take: () => report, wait: async () => false, stop: async () => {} };
const local: LocalExecutorOptions = {};
const name: ProviderName = "openai";

const options: AgentOptions = {
  provider: createProvider(name, {}) ?? new MyProvider(),
  executor: new MyExecutor(),
  tools: [tool],
  canUseTool,
  askUser,
  hooks,
  instructions,
  skills,
  deferred,
  background,
};
export const agent: Agent = new Agent(options);
export const executor: Executor = new LocalExecutor("/work", local);
export const onEvent = ({ event }: Envelope): string => event.type;
export const text = (r: RunResult): string => r.result;
