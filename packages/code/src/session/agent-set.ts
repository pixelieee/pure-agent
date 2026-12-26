// The agents of this process: read at the start, and again when the user changes them over --rpc. A change to one counts
// from its next start. The list that the model chooses from is part of every request, so it stays for a whole task.
import type { AgentModel } from "./agent-model.js";
import type { AgentDef } from "./agents.js";

/** What was found: the agents, and what is wrong in their files and in the `agents` setting. */
export interface FoundAgents {
  agents: readonly AgentDef[];
  diagnostics: readonly string[];
}

export class AgentSet {
  private found: FoundAgents;
  /** The agents as they were when the task began, or now when none runs. */
  offered: readonly AgentDef[];

  /** `find` reads the files and the setting; `own` is agentModel() in this session, which throws when a model can't be used. */
  constructor(
    private readonly find: () => FoundAgents,
    readonly own: (def: AgentDef) => AgentModel | undefined,
  ) {
    this.found = find();
    this.offered = this.found.agents;
  }

  /** The agents as they are now. */
  get list(): readonly AgentDef[] {
    return this.found.agents;
  }

  get(name: string): AgentDef | undefined {
    return this.list.find((a) => a.name === name);
  }

  /** What is wrong in the files and in the setting. */
  get diagnostics(): readonly string[] {
    return this.found.diagnostics;
  }

  /** Read the files and the setting again. */
  reload(): void {
    this.found = this.find();
  }

  /** A task begins: the model gets the list as it is now. */
  offer(): void {
    this.offered = this.found.agents;
  }
}
