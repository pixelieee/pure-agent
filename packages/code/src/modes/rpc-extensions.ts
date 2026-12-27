// What the user and the project give the agent besides its tools, over --rpc: the instruction files, the memory, the
// skills and the hooks;
// the MCP servers are in rpc-mcp.ts. Approving a project's hooks lets its programs run, so an approval names what the client
// was shown by its hash, and is refused when that has changed.
import { enableHook, removeHook, saveHook } from "../config/hook-file.js";
import { MEMORY_LIMIT } from "../config/memory.js";
import type { MemoryLine, RemovedLine } from "../config/memory-write.js";
import { pureHome } from "../config/paths.js";
import { enableSkill } from "../config/skills.js";
import { readUserInstructions, saveUserInstructions } from "../config/user-instructions.js";
import type { ModeContext } from "./context.js";
import { canLoadSkills, hookRow, reloadSkills } from "./extensions.js";
import { MCP_REQUESTS } from "./rpc-mcp.js";
import { isObject } from "../config/settings.js";
import { idsOf, optional, required, type RpcMessage, type RpcRequest, versionFrom } from "./rpc-message.js";

/** The `instructions` line: the files as the next task will have them, without their text. */
async function instructionsOf({ session }: ModeContext) {
  const found = await session.instructionFiles();
  return {
    type: "instructions",
    off: found === undefined,
    files: (found?.files ?? []).flatMap((f) =>
      f.kind === "memory" ? [] : [{ path: f.path, source: f.scope, bytes: f.bytes, ...(f.truncated ? { truncated: true } : {}) }],
    ),
    skipped: found?.skipped ?? [],
  };
}

/** The `memory` line: both files as they are now, also when the model gets none. */
const memoryOf = ({ memory }: ModeContext, { added, removed }: { added?: MemoryLine; removed?: RemovedLine } = {}) => ({
  type: "memory",
  off: memory.off !== undefined,
  limit: MEMORY_LIMIT,
  files: memory.read().map(({ given, ...file }) => ({ ...file, given: Buffer.byteLength(given) })),
  suggestions: memory.suggestions(),
  ...(memory.byModel ? { saved: memory.byModel } : {}),
  ...(added ? { added } : {}),
  ...(removed ? { removed } : {}),
});

/** The number of a suggestion. */
const idIn = ({ type, id }: RpcMessage): number => {
  if (typeof id !== "number" || !Number.isSafeInteger(id)) throw new Error(`${String(type)} needs the "id" of a suggestion, a number`);
  return id;
};

const levelIn = ({ type, level }: RpcMessage): MemoryLine["level"] => {
  if (level === undefined || level === "project") return "project";
  if (level === "global") return level;
  throw new Error(`${String(type)} takes as "level" project or global`);
};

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
    enabled: s.enabled,
  })),
  loadable: canLoadSkills(ctx),
  problems: ctx.skills.diagnostics,
});

/** The `hooks` line. */
const hooksOf = (ctx: ModeContext) => ({ type: "hooks", hooks: ctx.hooks.defs.map((def) => hookRow(ctx, def)) });

/** Go by the user's changed file. */
function refreshed(ctx: ModeContext, removed?: string) {
  ctx.hooks.refresh(removed);
  return hooksOf(ctx);
}

/** The requests about what the agent is given. Also while a task runs, as the slash commands. */
export const EXTENSION_REQUESTS: Record<string, RpcRequest> = {
  ...MCP_REQUESTS,
  instructions: { run: instructionsOf },

  user_instructions: { run: () => ({ type: "user_instructions", ...readUserInstructions(pureHome()) }) },

  save_user_instructions: {
    run(_ctx, msg) {
      const version = versionFrom(msg);
      if (typeof msg.text !== "string" || version === undefined)
        throw new Error('save_user_instructions needs a string "text", and the "version" that user_instructions gave');
      return { type: "user_instructions", ...saveUserInstructions(pureHome(), msg.text, version) };
    },
  },

  memory: { run: (ctx) => memoryOf(ctx) },

  remember: { run: (ctx, msg) => memoryOf(ctx, { added: ctx.memory.add(levelIn(msg), required(msg, "text")) }) },

  forget: {
    run(ctx, msg) {
      return memoryOf(ctx, { removed: ctx.memory.remove({ level: levelIn(msg), line: required(msg, "line") }) });
    },
  },

  restore_memory: {
    run(ctx, msg) {
      const { at } = msg;
      if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) throw new Error('restore_memory needs "at" as "removed" gave it');
      ctx.memory.restore({ level: levelIn(msg), line: required(msg, "line"), at });
      return memoryOf(ctx);
    },
  },

  undo_memory: {
    run(ctx, msg) {
      if (typeof msg.n !== "number") throw new Error('undo_memory needs "n" as "saved" gave it');
      ctx.memory.undo(msg.n);
      return memoryOf(ctx);
    },
  },

  accept_memory: {
    run(ctx, msg) {
      const change = { ...(msg.level === undefined ? {} : { level: levelIn(msg) }), text: optional(msg, "text") };
      return memoryOf(ctx, { added: ctx.memory.accept(idIn(msg), change) });
    },
  },

  drop_memory: {
    run(ctx, msg) {
      ctx.memory.drop(idIn(msg));
      return memoryOf(ctx);
    },
  },

  skills: {
    run(ctx, msg) {
      if (msg.reload !== undefined && typeof msg.reload !== "boolean") throw new Error('"reload" is true or false');
      if (msg.reload) reloadSkills(ctx);
      return skillsOf(ctx);
    },
  },

  enable_skill: {
    run(ctx, msg) {
      const name = required(msg, "name");
      if (typeof msg.enabled !== "boolean") throw new Error('enable_skill needs "enabled", true or false');
      if (!ctx.skills.skills.some((s) => s.name === name)) throw new Error(`no skill named "${name}"`);
      enableSkill(pureHome(), name, msg.enabled);
      reloadSkills(ctx);
      return skillsOf(ctx);
    },
  },

  hooks: { run: hooksOf },

  enable_hook: {
    run(ctx, msg) {
      const id = required(msg, "id");
      if (typeof msg.enabled !== "boolean") throw new Error('enable_hook needs "enabled", true or false');
      enableHook(pureHome(), id, msg.enabled);
      return refreshed(ctx);
    },
  },

  save_hook: {
    run(ctx, msg) {
      if (!isObject(msg.hook)) throw new Error('save_hook needs an object "hook"');
      saveHook(pureHome(), msg.hook, optional(msg, "id"));
      return refreshed(ctx);
    },
  },

  remove_hook: {
    run(ctx, msg) {
      const id = required(msg, "id");
      removeHook(pureHome(), id);
      return refreshed(ctx, id);
    },
  },

  approve_hooks: {
    run(ctx, msg) {
      ctx.hooks.approve(idsOf(msg));
      return hooksOf(ctx);
    },
  },

  revoke_hooks: {
    run(ctx, msg) {
      ctx.hooks.revoke(idsOf(msg));
      return hooksOf(ctx);
    },
  },
};
