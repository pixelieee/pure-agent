// The request of `pure --rpc` that writes down a recording: the client records, the provider that the user chose for it
// listens. The words go to the client only; no task sees them until it sends them.
import { AUDIO_ENDINGS, createProvider, isProvider } from "@pure-agent/ai";
import type { ModeContext } from "./context.js";
import { isBase64 } from "./rpc-content.js";
import { required, type RpcMessage, type RpcRequest } from "./rpc-message.js";

/** Characters of base64 in a recording: about an hour and a half of speech as a browser records it, below OpenAI's own limit of 25 MB. */
const LARGEST = 25 * 1024 * 1024;

function audioOf(msg: RpcMessage): { mediaType: string; data: Uint8Array<ArrayBuffer> } {
  const { media_type, data } = (typeof msg.audio === "object" && msg.audio !== null ? msg.audio : {}) as Record<string, unknown>;
  const kinds = Object.keys(AUDIO_ENDINGS);
  if (typeof media_type !== "string" || !kinds.includes(media_type)) throw new Error(`"audio" needs a "media_type": ${kinds.join(", ")}`);
  if (typeof data === "string" && data.length > LARGEST) throw new Error("the recording is larger than 25 MB in base64");
  if (typeof data !== "string" || !isBase64(data)) throw new Error('"audio" needs its bytes in base64 as "data"');
  return { mediaType: media_type, data: new Uint8Array(Buffer.from(data, "base64")) };
}

export const AUDIO_REQUESTS: Record<string, RpcRequest> = {
  transcribe: {
    slow: true,
    async run({ env, session }: ModeContext, msg, _late, gone) {
      const name = required(msg, "provider");
      const model = required(msg, "model");
      const audio = audioOf(msg);
      if (!isProvider(name, session.providers)) throw new Error(`there is no provider ${name}`);
      const provider = createProvider(name, env, session.providers);
      if (!provider?.transcribe) throw new Error(`${name} has no speech to text: its API is Anthropic Messages`);
      return { type: "transcript", text: await provider.transcribe({ ...audio, model }, gone) };
    },
  },
};
