// What a session has in place of a model API while the provider that was chosen can't be used, and pure waits for a setup:
// it answers every request with the reason, so that nothing goes to a provider that nobody chose.
import type { Provider } from "@pure-agent/ai";
import type { AgentSession } from "./agent-session.js";

/** Sends nothing. `problem` says why the chosen provider can't be used, for the user. */
export class NoProvider implements Provider {
  readonly name = "none";
  constructor(readonly problem: string) {}
  sample(): Promise<never> {
    return Promise.reject(new Error(`no provider is set up: ${this.problem}`));
  }
}

/** Why the provider that was chosen can't be used, while the session has none for that; undefined otherwise. */
export function providerProblem({ agent }: Pick<AgentSession, "agent">): string | undefined {
  return agent.provider instanceof NoProvider ? agent.provider.problem : undefined;
}
