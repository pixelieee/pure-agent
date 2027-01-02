#!/usr/bin/env node
// pure — Pure Code's command, and its composition root: parse the arguments, build the settings and the
// session, pick a mode. The only module with side effects at import time.
//   pure                     interactive
//   pure "task"              one task, human-readable
//   pure --json "task"       one task, events as NDJSON (task may also come on stdin)
//   pure --rpc               long-lived stdio JSON-lines protocol for IDEs and harnesses
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { useEnvProxy, type JSONSchema } from "@pure-agent/ai";
import { agentsMd, checkSchema, defaultSystemPrompt, LocalExecutor, type CanUseTool, type Hook, type LogEvent, type Tool } from "@pure-agent/core";
import {
  allowsProtected,
  HELP,
  parseAllow,
  parseArgs,
  parseMaxTurns,
  parseMcpWait,
  parsePassEnv,
  parsePreset,
  parseTimeout,
  parseTools,
  workerArgs,
} from "./cli/args.js";
import { loadCredentials, shellEnv, undecidedKey } from "./config/credentials.js";
import { compatNotice, compatReason, credentialSource } from "./config/endpoint.js";
import { McpHub } from "@pure-agent/mcp";
import { HookApprovals, hookSet, loadHooks } from "./config/hooks.js";
import { hubServers, loadMcp, mcpSet } from "./config/mcp.js";
import { withMemory } from "./config/memory.js";
import { Memory } from "./config/memory-set.js";
import { enabledSkills, loadSkills } from "./config/skills.js";
import { parseWorkerTrust, WORKER_TRUST, type WorkerTrust } from "./config/worker-trust.js";
import { agentModel } from "./session/agent-model.js";
import { AgentSet } from "./session/agent-set.js";
import { agentTool, BUILTIN_AGENTS, loadAgents, withSettings, type AgentDef } from "./session/agents.js";
import { createMcpSpill } from "./common/mcp-output.js";
import { oneLine } from "./common/terminal-text.js";
import { askUserTool, HEADLESS_NOTICE } from "./session/ask-user.js";
import { checklistReminder, checklistTool } from "./session/checklist.js";
import { speechReminder } from "./session/speech.js";
import { followSubAgents } from "./session/outside.js";
import { rememberTool } from "./session/remember-tool.js";
import { kept, suggested } from "./commands/memory.js";
import { takeNodeSwitch } from "./config/own-node.js";
import { pureHome } from "./config/paths.js";
import { notThere } from "./config/not-there.js";
import { loadConfig, parseProviders, readAgentSettings } from "./config/settings.js";
import { protectedDenial, protectedPathsHook } from "./session/protected-paths.js";
import { startEffort, startGuard, startModel, startOrAsk } from "./session/start.js";
import { NoProvider } from "./session/no-provider.js";
import { Approvals, isBash } from "./modes/approvals.js";
import { reportFailures } from "./modes/mcp-failures.js";
import { anthropicReady, readStdin, STDIN_CAP, type ModeContext } from "./modes/context.js";
import { InteractionGate } from "./modes/interaction-gate.js";
import { planCommands } from "./modes/plan-commands.js";
import { printPortrait } from "./modes/interactive/banner.js";
import { runInteractive } from "./modes/interactive/index.js";
import { askOnLine, askQuestionsOnLine, LineInput } from "./modes/interactive/lines.js";
import { runJson } from "./modes/json.js";
import { runPrint } from "./modes/print.js";
import { PrettyRenderer } from "./modes/render.js";
import { runRpc } from "./modes/rpc.js";
import { AgentSession } from "./session/agent-session.js";
import type { SessionSwarm } from "./session/session-options.js";
import { sessionCommands, withCommands } from "./session/session-commands.js";
import { cutNotice, readLog } from "./session/saved-log.js";
import { SessionStore } from "./session/store.js";
import { Swarm } from "./session/swarm.js";
import { swarmTools } from "./session/swarm-tools.js";
import { packageVersion } from "./version.js";

/** The variable that takes the session's own providers, as in the settings, to a swarm's workers. */
const WORKER_PROVIDERS = "PURE_WORKER_PROVIDERS";

function fail(msg: string): never {
  process.stderr.write(`pure: ${msg}\n`);
  process.exit(2);
}

const { opt, positionals } = (() => {
  try {
    return parseArgs();
  } catch (err) {
    fail((err as Error).message);
  }
})();

if (opt.help) {
  console.log(HELP);
  process.exit(0);
}
if (opt.version) {
  console.log(`pure ${packageVersion()}`);
  process.exit(0);
}
if (opt.banner) await printPortrait().then(() => process.exit(0));

// ---------- configuration ----------

const nodeSwitch = takeNodeSwitch(process.env);
const mode: "rpc" | "json" | "pretty" = opt.rpc ? "rpc" : opt.json ? "json" : "pretty";
// Settings files (~/.pure/config.json, then .pure/config.json here) fill in what flags and environment leave open.
// Keys saved by the first-run setup (only when the user chose to); the environment wins.
const warned = new Set<string>();
/** Each problem once: a file that is read again has the same ones. */
const warn = (msg: string) => {
  if (!warned.has(msg)) process.stderr.write(`pure: ${oneLine(msg)}\n`);
  warned.add(msg);
};
const undecided = opt.worker ? undefined : undecidedKey(pureHome(), process.env);
if (undecided) fail(undecided);
const shell = shellEnv(process.env);
loadCredentials(pureHome(), process.env, warn);
const config = loadConfig(pureHome(), path.resolve(opt.cwd ?? "."), warn);
for (const problem of notThere(config, path.resolve(opt.cwd ?? "."))) warn(problem);
// A worker's lead may use a provider that no settings file has, or has otherwise: one set for that session only.
if (opt.worker) config.providers = { ...config.providers, ...parseProviders(process.env[WORKER_PROVIDERS] ?? "{}") };
delete process.env[WORKER_PROVIDERS];
/** What a worker's lead lets it run of the project's. */
const leadTrusts = opt.worker ? parseWorkerTrust(process.env[WORKER_TRUST]) : undefined;
delete process.env[WORKER_TRUST];
/** The value, or exit with its error. */
const check = <T>(f: () => T): T => {
  try {
    return f();
  } catch (err) {
    fail((err as Error).message);
  }
};
const effort = check(() => startEffort(opt.effort, process.env, config));
const maxTurns = check(() => (opt["max-turns"] === undefined ? undefined : parseMaxTurns(opt["max-turns"])));
const timeout = opt.timeout === undefined ? undefined : check(() => parseTimeout(opt.timeout!));
// A one-shot run (a task argument, or one piped in) has nobody watching: the model is told its limits.
const oneShot = mode !== "rpc" && (positionals.length > 0 || !process.stdin.isTTY);
const tools: Tool[] = check(() => parseTools(opt.tools));
const preset = check(() => parsePreset(opt.preset, config.preset));
/** The tools pure adds on top of core's (sub-agents, ask_user, MCP): the code preset with the default tool list. */
const periphery = preset === "code" && opt.tools === undefined;
const allowed = check(() => parseAllow(opt.yes || opt.yolo, opt.allow));
// --yolo: protected paths don't ask either. The TUI turns this off and on with its yolo mode.
const bypass = { on: opt.yolo };

/** A flag's value, or with @, the file it names. */
const textOrFile = (v: string): string => {
  if (!v.startsWith("@")) return v;
  try {
    return fs.readFileSync(v.slice(1), "utf8");
  } catch {
    return fail(`cannot read ${v.slice(1)}`);
  }
};
const systemFlag = opt["system-prompt"] ?? opt.system;
const system = systemFlag === undefined ? undefined : textOrFile(systemFlag);
const appendSystem = (opt["append-system-prompt"] ?? []).map(textOrFile).join("\n\n").trim();
/** --json-schema: the shape of a one-shot run's answer. */
const outputSchema = (() => {
  const v = opt["json-schema"];
  if (v === undefined) return undefined;
  if (mode === "rpc") fail("--json-schema is for one-shot runs, not --rpc");
  let schema: unknown;
  try {
    schema = JSON.parse(textOrFile(v));
  } catch {
    return fail("--json-schema is not valid JSON");
  }
  const bad = checkSchema(schema, "--json-schema");
  if (bad) fail(bad);
  if ((schema as JSONSchema).type !== "object") fail('--json-schema must describe an object ("type": "object")');
  return schema as JSONSchema;
})();

let log: LogEvent[] | undefined;
if (opt.session && fs.existsSync(opt.session)) {
  try {
    log = readLog(fs.readFileSync(opt.session, "utf8"), () => warn(cutNotice(opt.session!)));
  } catch {
    fail(`${opt.session} is not a valid session log`);
  }
}

// Sessions are saved under ~/.pure/sessions/<project>/ unless --session names a file or --no-session is given.
if (opt["no-session"] && opt.session) fail("--no-session and --session <file> don't go together");
if (opt.checklist && mode !== "rpc") fail("--checklist needs --rpc: only a client can show the list");
if (opt.save && (opt["no-session"] || opt.session)) fail(`--save and ${opt.session ? "--session <file>" : "--no-session"} don't go together`);
const store = new SessionStore(pureHome(), path.resolve(opt.cwd ?? "."));
/** A saved session to continue (-c, --resume), drawn once by the TUI. */
let resumed: { id: string; created: number } | undefined;
if (!opt.session && (opt.continue || opt.resume)) {
  const meta = opt.resume ? store.find(opt.resume) : store.list()[0];
  if (!meta)
    fail(
      opt.resume ? `no saved session "${opt.resume}" for this directory (pure -c continues the latest)` : "no saved session for this directory yet",
    );
  try {
    log = store.load(meta.id, () => warn(cutNotice(`session ${meta.id}`)));
  } catch {
    fail(`session ${meta.id} cannot be read`);
  }
  resumed = { id: meta.id, created: meta.created };
}

const env = process.env;
useEnvProxy(); // HTTPS_PROXY etc., where Node supports it
/** Where Anthropic credentials come from (see endpoint.ts); checked once at startup. */
const credentials = await credentialSource();
const interactiveTTY = mode === "pretty" && process.stdin.isTTY === true && process.stdout.isTTY === true;
const {
  provider: providerName,
  why: providerWhy,
  project: projectsProvider,
  model,
  client: provider,
} = check(() => {
  const args = [{ provider: opt.provider, model: opt.model }, env, config, credentials !== null] as const;
  // The TUI starts with a setup when the provider can't be used, and a client can send one. Nobody else is asked.
  const tui = interactiveTTY && !oneShot && !opt.plain && env.TERM !== "dumb";
  return tui || mode === "rpc" ? startOrAsk({ flags: tui }, ...args) : startModel(...args);
});
if (projectsProvider) warn(projectsProvider.says);
// Compatible mode is an Anthropic-protocol setting: other providers ignore it.
const compatWhy =
  providerName === "anthropic" && !(provider instanceof NoProvider) ? compatReason({ compat: opt.compat, noCompat: opt["no-compat"] }) : null;
const compat = compatReason({ compat: opt.compat, noCompat: opt["no-compat"] }) !== null;
// Said once on stderr in every mode, so a run with a weaker request is never silent.
if (compatWhy) process.stderr.write(compatNotice(compatWhy) + "\n");

/** Nobody can answer or approve: a one-shot run without a terminal on both ends, or --json. */
const headless = oneShot && !interactiveTTY;
/** ask_user is listed where someone can answer it (an --rpc client, a person at the terminal), with the default tools. */
const canAsk = (mode === "rpc" || interactiveTTY) && periphery && !opt.worker;

/** Piped stdin, or exit 2 when it is over the cap. */
async function stdinOrFail(): Promise<string | null> {
  const text = await readStdin();
  if (text === null) fail(`stdin is over ${STDIN_CAP / 1024 / 1024} MB`);
  return text;
}

/** Safe headless interaction defaults until a mode binds its own approve/askUser/swarmNote handlers. */
const gate = new InteractionGate();
/** Ctrl+C: interrupt the running task, or quit. Until the modes can run one, both only quit. */
let onInterrupt: () => void = () => process.exit(130);
/** SIGTERM: stop the task, save the session, exit 143 (the modes exit once the task has stopped). */
let onTerminate: () => void = () => process.exit(143);
process.on("SIGINT", () => onInterrupt());
process.on("SIGTERM", () => onTerminate());

// ---------- agent ----------

// Hooks: the user's run; the project's once approved (/hooks), or with --trust-hooks for this run. None inside a
// hook's own pure (PURE_HOOK_DEPTH), so a hook that runs pure can't loop.
const projectDir = path.resolve(opt.cwd ?? ".");
const noHooks = opt["no-hooks"] === true || !!process.env.PURE_HOOK_DEPTH;
const hookDefs = noHooks ? [] : loadHooks(pureHome(), projectDir, warn);
/** The session, for the hooks and the sub-agents, which are made before it. They ask only once a mode runs. */
let theSession = (): AgentSession => {
  throw new Error("the session is still initializing");
};
const hooks = hookSet(hookDefs, {
  home: pureHome(),
  projectDir,
  approvals: new HookApprovals(path.join(pureHome(), "hook-approvals.json")),
  none: noHooks,
  trust: opt["trust-hooks"] || leadTrusts?.hooks,
  fields: () => {
    const { id } = theSession();
    return { session_id: id ?? "", transcript_path: opt.session ? path.resolve(opt.session) : id ? store.file(id) : "" };
  },
});
const pendingHooks = hookDefs.filter((d) => hooks.status(d) === "pending").length;
if (pendingHooks)
  warn(
    `${pendingHooks} hook${pendingHooks === 1 ? "" : "s"} in .pure/config.json ${pendingHooks === 1 ? "is" : "are"} not approved and won't run · ${interactiveTTY ? "/hooks reviews them" : "--trust-hooks runs them for this run"}`,
  );

// Skills: .agents/skills up to the repository root, ~/.pure/skills, ~/.agents/skills, and skills.paths.
const findSkills = () => loadSkills({ cwd: projectDir, home: pureHome(), paths: config.skills?.paths });
const skills = findSkills();
if (skills.diagnostics.length)
  warn(
    `${skills.diagnostics.length} problem${skills.diagnostics.length === 1 ? "" : "s"} with skills · ${interactiveTTY ? "/skills shows them" : skills.diagnostics[0]}`,
  );

// Memory: ~/.pure/memory.md and the project's own. It goes with the instruction files, and is a part of pure, not of core.
const memory = new Memory(
  pureHome(),
  projectDir,
  opt["no-context-files"]
    ? "--no-context-files"
    : preset === "core"
      ? "the core preset has none"
      : config.memory === false
        ? '"memory": false in your config.json'
        : undefined,
);
if (!memory.off) for (const f of memory.read()) if (f.problem) warn(`${f.path} ${f.problem}`);

// Sub-agents: the agent tool, unless --tools chose the tools or the preset is core. Built-ins, then .agents/agents/*.md files.
const withFiles = periphery && !opt.worker;
let agentFiles = withFiles;
let agentSettings = config.agents;
let anthropicCredentials = credentials;
const agents = new AgentSet(
  () => {
    const problems: string[] = [];
    agentSettings = readAgentSettings(pureHome(), agentSettings, (msg) => problems.push(msg));
    const files = agentFiles ? loadAgents({ cwd: projectDir, home: pureHome() }) : { agents: [], diagnostics: [] };
    const { agents, diagnostics } = withSettings([...BUILTIN_AGENTS, ...files.agents], agentSettings);
    return { agents, diagnostics: [...problems, ...files.diagnostics, ...diagnostics] };
  },
  (def) =>
    agentModel(def, theSession(), { anthropic: () => anthropicReady({ credentials: anthropicCredentials, env }), compaction: config.compaction }),
);
// Without the agent tool nothing here needs the files; a client that asks for the agents gets them all the same.
agentFiles = true;
if (withFiles) for (const d of agents.diagnostics) warn(d);
/** Workers do whole tasks: `general` first, so it is the default. */
const rolesOf = (defs: readonly AgentDef[]) =>
  [...defs.filter((a) => a.name === "general"), ...defs.filter((a) => a.name !== "general")].filter((a) => withFiles || a.source === "builtin");

// MCP servers: ~/.pure/mcp.json and --mcp-config files start; the project's .mcp.json once approved (/mcp), or with
// --trust-project-mcp for this run. They connect in the background; their tools reach the model as deferred tools.
const readMcp = () => loadMcp({ home: pureHome(), projectDir, files: opt["mcp-config"], off: opt["no-mcp"] || preset === "core" });
const mcpDefs = mcpSet(readMcp(), {
  projectDir,
  approvals: new HookApprovals(path.join(pureHome(), "mcp-approvals.json")),
  trust: opt["trust-project-mcp"] || leadTrusts?.mcp,
});
for (const d of mcpDefs.diagnostics) warn(d);
const pendingMcp = mcpDefs.defs.filter((d) => mcpDefs.status(d) === "pending").length;
if (pendingMcp)
  warn(
    `${pendingMcp} MCP server${pendingMcp === 1 ? "" : "s"} in .mcp.json ${pendingMcp === 1 ? "is" : "are"} not approved and won't start · ${interactiveTTY ? "/mcp reviews them" : "--trust-project-mcp starts them for this run"}`,
  );
const mcpOutput = path.join(pureHome(), "mcp-output");
const { servers, ...about } = hubServers(mcpDefs);
const hub = new McpHub(servers, {
  ...about,
  cwd: projectDir,
  // An output over 20,000 characters is cut; all of it goes here, for the model to read.
  spill: createMcpSpill(mcpOutput),
});
const mcpStarted = mcpDefs.defs.some((d) => mcpDefs.status(d) === "starts") ? hub.start() : Promise.resolve();
process.on("exit", () => void hub.close());

// Commands don't inherit variables that look like secrets (see LocalExecutor), except these.
const passEnv = check(() => parsePassEnv(opt["pass-env"], process.env));
const mcpWait = check(() => parseMcpWait(process.env));

const rules = agentsMd({ home: pureHome() });

// A hook's "ask" always goes to the person (or is denied without one), whatever --allow says.
const canUseTool: CanUseTool = (call, tool, signal, opts) => {
  // Its server was replaced while a hook looked at the call: an answer, and an "always", would be about the one there now.
  if (!hub.serves(tool)) return { deny: "The server of this tool was closed or changed. The user did not decide about the call." };
  return !opts?.ask && allowed.has(tool.permission) ? true : gate.approve(call, tool, signal, { ...opts, asksInPlan: hub.asksInPlan(tool) });
};

/** The swarm for /swarm and --swarm. Its workers are this same program (session/worker.ts), on the session's model unless their role has its own. */
const makeSwarm: SessionSwarm = (dir, past, session) => {
  const swarm = new Swarm({
    dir,
    past,
    cwd: projectDir,
    offered: () => rolesOf(agents.offered),
    roles: () => rolesOf(agents.list),
    ...config.swarm,
    launch: (role, file, prompt) => {
      const { label: model, effort } = agents.own(role) ?? { label: session.label, effort: session.effortUsed };
      return {
        command: process.execPath,
        args: [
          fileURLToPath(import.meta.url),
          ...workerArgs(opt, { model, effort, session: file, tools: role.tools, prompt }),
          ...(role.lean && !opt["no-context-files"] ? ["--no-context-files"] : []),
        ],
        // The keys are in the environment already.
        env: {
          ...process.env,
          ...nodeSwitch,
          [WORKER_PROVIDERS]: JSON.stringify(session.providers),
          [WORKER_TRUST]: JSON.stringify({ mcp: [...mcpDefs.trusted], hooks: [...hooks.trusted] } satisfies WorkerTrust),
        },
      };
    },
    gate: (call, tool, signal, o) => {
      // The worker's own hook asks for a protected path; the lead's --allow protected and yolo mode cover it here.
      const ask = o.ask && protectedDenial(o.ask) && (bypass.on || allowsProtected(opt.allow)) ? undefined : o.ask;
      return !ask && allowed.has(tool.permission) ? true : gate.approve(call, tool, signal, { ask, from: o.from });
    },
    note: gate.swarmNote,
  });
  return { swarm, tools: swarmTools(swarm, () => rolesOf(agents.offered)) };
};
// Commands that go on beside the agent's turns. Not where nobody would hear of a late end: a one-shot run, a swarm's worker.
const commands =
  periphery && !oneShot && !opt.worker
    ? sessionCommands(
        pureHome(),
        () => theSession().id,
        (command) => ctx.commandChanged(command),
      )
    : undefined;
// The repeat guard: built in (not a configured hook, so --no-hooks keeps it); `repeatGuard: false` turns it off.
const guard = check(() => startGuard(config));
// Protected paths: built in and last, so it sees a path a user hook rewrote; --allow protected turns it off.
const protect = allowsProtected(opt.allow) ? [] : [protectedPathsHook({ extra: config.protectedPaths, home: pureHome(), off: () => bypass.on })];
/** What the model says as it works is for a user who reads along: not a script, nor the lead of a swarm's worker. */
const narrate = { on: config.narrate ?? !!opt.checklist, reaches: periphery && !headless && !opt.worker };
/** What the sub-agents read, for the remember tool. */
const followed = followSubAgents(projectDir);
/** The configured hooks that the agent has, to tell when they have changed, and their definitions. */
let given = hooks.hooks;
let givenDefs = [...hooks.defs];
const agentHooks = (reminder: readonly Hook[]) => {
  given = hooks.hooks;
  givenDefs = [...hooks.defs];
  return [...guard, ...reminder, ...given, ...followed.hooks, ...protect];
};
const session = (() => {
  let reminder: Hook[] = [];
  try {
    const executor =
      passEnv.length || config.shell
        ? new LocalExecutor(opt.cwd ?? process.cwd(), {
            ...(passEnv.length ? { passSecrets: passEnv } : {}),
            ...(config.shell ? { shell: config.shell } : {}),
          })
        : undefined;
    return new AgentSession({
      agent: (s) => {
        // A client that shows the list of steps is to have one, from an agent that has the tool for it.
        reminder = periphery
          ? [...(narrate.reaches ? [speechReminder] : []), ...(opt.checklist ? [checklistReminder] : [])].flatMap((of) =>
              of(
                () => s.agent().log,
                () => narrate.on,
              ),
            )
          : [];
        return {
          system,
          ...(appendSystem ? { appendSystem } : {}),
          tools: periphery
            ? [
                ...withCommands(tools, commands),
                // A swarm's workers do their part themselves.
                ...(opt.worker
                  ? []
                  : [
                      agentTool(
                        agents,
                        () => s.agent(),
                        () => system ?? defaultSystemPrompt(s.agent().executor),
                      ),
                    ]),
                ...(canAsk ? [askUserTool] : []),
                ...(opt.checklist ? [checklistTool] : []),
                ...(canAsk && !memory.off
                  ? [
                      rememberTool(memory, () => ({ id: s.id(), agent: s.agent() }), {
                        root: projectDir,
                        saves: () => config.memory !== "ask" && gate.permissionMode() !== "plan",
                        followed,
                        // A client of --rpc sees the call, and asks for `memory`.
                        told: (is, instead) => mode !== "rpc" && s.notify("id" in is ? suggested(is, instead) : kept(is)),
                      }),
                    ]
                  : []),
              ]
            : tools,
          cwd: opt.cwd,
          ...(executor ? { executor } : {}),
          ...(maxTurns ? { maxTurns } : {}),
          ...(timeout ? { timeout } : {}),
          ...(oneShot || opt.worker ? { limitNotices: true } : {}),
          ...(outputSchema ? { output: { schema: outputSchema } } : {}),
          canUseTool,
          askUser: gate.askUser,
          showThinking: !opt["no-thinking"],
          hooks: agentHooks(reminder),
          ...(opt["no-context-files"] ? {} : { instructions: memory.off ? rules : withMemory(rules, memory.read) }),
          ...(enabledSkills(skills).length ? { skills: enabledSkills(skills) } : {}),
          ...(mcpDefs.defs.length && periphery ? { deferred: hub } : {}),
          ...(config.compaction ? { compaction: config.compaction } : {}),
        };
      },
      provider: providerName,
      api: provider,
      providerWhy,
      model,
      effort,
      compat,
      env,
      store,
      modelCache: path.join(pureHome(), "models.json"),
      providers: config.providers,
      notes: config.notes,
      ...(commands ? { commands } : {}),
      file: opt.session,
      ...(opt.worker ? { worker: true } : { swarm: makeSwarm }),
      // --no-session with -c or --resume: continue that conversation without saving over it.
      resume: log && { log, ...(opt["no-session"] ? {} : resumed), draw: !!resumed },
      // MCP servers with exposure "direct": their tools are declared to the model if connected by the first task.
      ...(mcpDefs.defs.length && periphery ? { direct: () => hub.directTools() } : {}),
      renew: (s) => {
        // The first server came after the start: from the next task on the agent has the tools that reach it.
        const deferred = mcpDefs.defs.length && periphery && !s.agent.tools.some((t) => t.name === "tool_call");
        const other = given !== hooks.hooks; // the user's hooks were changed
        return deferred || other ? { ...(deferred ? { deferred: hub } : {}), ...(other ? { hooks: agentHooks(reminder) } : {}) } : undefined;
      },
    });
  } catch (err) {
    fail(err instanceof Error && "code" in err && err.code === "ENOENT" ? `no such directory: ${opt.cwd}` : String(err));
  }
})();
theSession = () => session;
const bash = isBash(session.agent.executor.shell, config.shell);
const ctx: ModeContext = {
  shell,
  mode,
  opt,
  env,
  config,
  session,
  allowed,
  bypass,
  narrate,
  approvals: new Approvals(
    (answer) => ctx.current?.send(answer),
    bash,
    "ask",
    undefined,
    // A hook that was changed counts until the running agent has the new one.
    planCommands({ cwd: session.agent.executor.cwd, bash, hooks: () => [...hooks.defs, ...givenDefs], env: process.env }),
  ),
  compat,
  get credentials() {
    return anthropicCredentials;
  },
  set credentials(next) {
    anthropicCredentials = next;
  },
  typed: new Set(),
  current: null,
  interactive: false,
  approve: gate.approve,
  askUser: gate.askUser,
  swarmNote: gate.swarmNote, // nothing, unless a mode sets it: the plain output shows a worker's end already
  commandChanged: () => {},
  renderer: new PrettyRenderer("agent"),
  lines: new LineInput(() => onInterrupt()),
  hooks,
  skills: { ...skills, reload: findSkills },
  memory,
  agents,
  mcp: { set: mcpDefs, hub, load: readMcp, since: Date.now() },
  forgetTools: (prefix) => ctx.approvals.forgetTools(prefix),
};
gate.attach(ctx);
if (interactiveTTY) gate.bind({ approve: askOnLine(ctx), askUser: askQuestionsOnLine(ctx) });
onInterrupt = () => (ctx.current ? ctx.current.send({ type: "interrupt" }) : (ctx.lines.menu?.hide(), process.exit(130)));
onTerminate = () => ((ctx.terminated = true), ctx.current ? ctx.current.send({ type: "interrupt" }) : process.exit(143));

// A client of --rpc sees the state of each server.
if (mode !== "rpc") reportFailures(hub, mcpStarted, (text) => session.notify(text));

// ---------- run ----------

if (mode === "rpc") {
  if (opt.save && !session.id) session.newSession(); // first: a swarm's folder is named after the session
  if (opt.swarm) session.startSwarm();
  await runRpc(ctx, mcpWait);
}
let task = positionals.join(" ").trim();
const piped = !process.stdin.isTTY;
if (task === "-" || (!task && piped)) task = (await stdinOrFail()) ?? "";
else if (task && piped && mode !== "rpc") {
  // A task and piped input: `git diff | pure "review this"`. The input follows the task in a <stdin> block.
  // Read to the end, as codex does; a caller that leaves stdin open is told why pure waits.
  const note = setTimeout(() => process.stderr.write("pure: reading more input from stdin (close it, or use </dev/null)…\n"), 2000);
  const more = await stdinOrFail();
  clearTimeout(note);
  if (more) task += `\n\n<stdin>\n${more}\n</stdin>`;
}
// Nobody is at the prompt: the first request waits for every server to connect or fail. (--rpc has a wait of its own.)
if (task) await mcpStarted;
if (task && headless) session.agent.notice(HEADLESS_NOTICE, "headless");
// A one-shot run is saved like an interactive one, so `pure -c` can go on after it; --no-session opts out.
if (task && !session.file && !session.id && !opt["no-session"]) session.newSession();
if (opt.swarm) {
  if (!session.file && !session.id && !opt["no-session"]) session.newSession();
  session.startSwarm();
}
if (task) await (mode === "json" ? runJson(ctx, task) : runPrint(ctx, task));
if (mode === "json") fail("--json needs a task (as an argument or on stdin)");
await runInteractive(ctx);
