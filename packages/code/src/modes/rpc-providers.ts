// The requests of `pure --rpc` about one provider that is set up already. `providers`, which lists them, and `setup` are
// in rpc-requests.ts.
import { isProvider } from "@pure-agent/ai";
import { checkProvider } from "../session/check-provider.js";
import type { ModeContext } from "./context.js";
import { required, type RpcMessage, type RpcRequest } from "./rpc-message.js";

/** The provider that a line names. Throws when there is none of that name. */
function providerOf({ session }: ModeContext, msg: RpcMessage): string {
  const name = required(msg, "name");
  if (!isProvider(name, session.providers)) throw new Error(`there is no provider ${name}`);
  return name;
}

/** The requests about one provider, by the `type` of their line. */
export const PROVIDER_REQUESTS: Record<string, RpcRequest> = {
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
};
