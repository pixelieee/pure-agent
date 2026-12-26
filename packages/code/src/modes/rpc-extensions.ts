// What the user and the project give the agent besides its tools, over --rpc: the instruction files and the skills.
import type { ModeContext } from "./context.js";
import { canLoadSkills, reloadSkills } from "./extensions.js";
import type { RpcRequest } from "./rpc-message.js";

/** The `instructions` line: the files as the next task will have them, without their text. */
async function instructionsOf({ session }: ModeContext) {
  const found = await session.instructionFiles();
  return {
    type: "instructions",
    off: found === undefined,
    files: (found?.files ?? []).map((f) => ({ path: f.path, source: f.scope, bytes: f.bytes, ...(f.truncated ? { truncated: true } : {}) })),
    skipped: found?.skipped ?? [],
  };
}

/** The `skills` line: those found at the start, or at the last reload. */
const skillsOf = (ctx: ModeContext) => ({
  type: "skills",
  skills: ctx.skills.skills.map((s) => ({
    name: s.name,
    description: s.description,
    source: s.scope,
    path: s.dir,
    modelInvocable: s.modelInvocable !== false,
    userInvocable: s.userInvocable,
  })),
  loadable: canLoadSkills(ctx),
  problems: ctx.skills.diagnostics,
});

/** The requests about what the agent is given. Also while a task runs, as the slash commands. */
export const EXTENSION_REQUESTS: Record<string, RpcRequest> = {
  instructions: { run: instructionsOf },

  skills: {
    run(ctx, msg) {
      if (msg.reload !== undefined && typeof msg.reload !== "boolean") throw new Error('"reload" is true or false');
      if (msg.reload) reloadSkills(ctx);
      return skillsOf(ctx);
    },
  },
};
