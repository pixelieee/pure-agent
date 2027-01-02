// What the interactive session needs from the program around it: index.ts gives it from the agent session, a test from a fake.
import type { Content, ContextUsage, Run } from "@pure-agent/core";
import type { ModelChoice, SessionChoice } from "@pure-agent/tui";
import type { CommandOutput } from "../../commands/index.js";
import type { ProviderSetup } from "../../config/configure-provider.js";
import type { Beside } from "../beside.js";
import type { SideAnswer } from "./btw-panel.js";
import type { FormHost, ProviderChoice } from "./provider-form.js";
import type { SetupResult } from "./setup.js";
import type { ViewSettings } from "./view-settings.js";

/** The program's side of the interactive session. What is optional is a function that not every program has. */
export interface Host {
  /** Start a task on the current agent. */
  start(content: Content): Run;
  /** For the status line: `provider/model`, effort, and the model's context window when known. */
  info(): { model: string; effort?: string; preferredEffort?: string; contextWindow?: number; usage?: ContextUsage };
  /** Run a slash command from the registry, printing to `out`. False quits. */
  command(name: string, arg: string, out: CommandOutput): Promise<boolean>;
  describeError(err: unknown): string;
  /** Log events of a conversation just loaded (-c, /resume), to draw once. */
  replay?(): { type: string }[] | undefined;
  /** Saved sessions of this directory for /resume, and the one in use. */
  sessions?(): { list: SessionChoice[]; current?: string };
  /** Models to offer in /model: every provider's with a key, or those of `only`, waiting for its list when none is at hand. */
  models?(only?: string): Promise<ModelChoice[]>;
  /** Effort levels of the current model when known; undefined when effort is not sent. */
  efforts?(): string[] | undefined;
  /** Keep the /view choices that were changed for the next start. */
  saveView?(changed: Partial<ViewSettings>): void;
  /** First run: use the key the user gave; returns lines saying where it went. */
  setup?(r: Extract<SetupResult, { kind: "key" }>): Promise<string[]>;
  /** /provider: the providers to list, where keys are saved, and applying what the form got (lines to print; `pick`: choose a model next). */
  providers?(): { list: ProviderChoice[]; credentialsFile: string };
  configureProvider?(r: ProviderSetup): Promise<{ lines: string[]; pick: boolean }>;
  /** The models a provider being added lists (see FormHost.models). */
  endpointModels?: FormHost["models"];
  /** Switch to a provider that is set up already; `pick`: it has no default model, so one is still to be picked. */
  useProvider?(name: string): Promise<{ lines: string[]; pick: boolean }>;
  /** Switch model (and optional effort) for this session only, without writing config.json. */
  setSessionModel?(spec: string, effort?: string): Promise<string[]>;
  /** /btw: a side question on the conversation so far, never saved; and the last one asked. */
  aside?(question: string, opts: { signal: AbortSignal; onText: (text: string) => void }): Promise<SideAnswer>;
  lastAside?(): { question: string; answer: SideAnswer } | undefined;
  /** /swarm: turn swarm mode on, before a task starts. Throws with a message for the user. */
  startSwarm?(): void;
  /** Whether what follows /swarm steps in with one worker: the command does it, also while a task runs. */
  workerStep?(arg: string): boolean;
  /** The swarm's workers and the background commands that are at work, and whether the agent has nothing to do but wait for them. */
  beside?(): Beside | undefined;
  /** Whether the task has waited for a shell command for a while, which the user may move to the background. */
  waitsForCommand?(): boolean;
  /** Move the commands that the task waits for to the background; whether there were any. */
  moveCommands?(): boolean;
}
