// The requests of `pure --rpc` about one provider that is set up already. `providers`, which lists them, and `setup` are
// in rpc-requests.ts.
import { isProvider } from "@pure-agent/ai";
import { credentialSource } from "../config/endpoint.js";
import { pureHome } from "../config/paths.js";
import { removeProvider } from "../config/remove-provider.js";
import { checkProvider } from "../session/check-provider.js";
import { leaveProvider } from "../session/setup-provider.js";
import type { ModeContext } from "./context.js";
import { required, type RpcMessage, type RpcRequest } from "./rpc-message.js";

/** The provider that a line names. Throws when there is none of that name. */
function providerOf({ session }: ModeContext, msg: RpcMessage): string {
  const name = required(msg, "name");
  if (!isProvider(name, session.providers)) throw new Error(`there is no provider ${name}`);
  return name;
}

/** The requests about one provider, by the `type` of their line. `stateOf` makes the `state` line. */
export const providerRequests = (stateOf: (ctx: ModeContext) => object): Record<string, RpcRequest> => ({
  check_provider: {
    slow: true,
    async run(ctx, msg) {
      const name = providerOf(ctx, msg);
      const { env, session, compat, credentials } = ctx;
      const none = name === "anthropic" && !credentials && !env.ANTHROPIC_API_KEY;
      return {
        type: "provider_check",
        name,
        ...(none ? { result: "no_key" } : await checkProvider(name, { env, providers: session.providers, compat })),
      };
    },
  },

  remove_provider: {
    async run(ctx, msg) {
      const name = providerOf(ctx, msg);
      if (name === "openai-compatible") throw new Error("openai-compatible has the key of openai: remove that");
      if (ctx.current) throw new Error("busy");
      const { session, env, shell, typed } = ctx;
      const kept = removeProvider(name, { home: pureHome(), shell, env, providers: session.providers, typed });
      session.forgetModels(name, true);
      if (name === "anthropic") {
        // The key that was found at the start may have been the saved one. A token or a profile is not pure's to remove.
        ctx.credentials = await credentialSource(env);
        const left = ctx.credentials;
        if (left && !kept.some((k) => k.name === left)) kept.push({ name: left, reason: "environment" });
      }
      leaveProvider(session, env, name, ctx.credentials !== null);
      return { type: "provider_removed", name, kept, state: stateOf(ctx) };
    },
  },
});
