// Speech to text over `pure --rpc` (modes/rpc-audio.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { stubServer } from "../../../test/helpers.mjs";
import { client, tmp } from "./cli-harness.mjs";

const audio = { media_type: "audio/webm", data: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).toString("base64") };

describe("--rpc: transcribe", () => {
  test("a recording goes to the provider that is named, and its words come back", async () => {
    const stub = await stubServer(() => ({ body: { text: "加一个重试" } }));
    const home = tmp();
    const providers = {
      voice: { api: "chat", baseURL: stub.url, keyEnv: "VOICE_KEY" },
      claude: { api: "anthropic", baseURL: stub.url, keyEnv: "VOICE_KEY" },
      locked: { api: "chat", baseURL: stub.url, keyEnv: "NO_SUCH_KEY" },
    };
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers }));
    try {
      const c = await client(["-C", tmp()], { PURE_HOME: home, VOICE_KEY: "voice-secret", NO_SUCH_KEY: "" });
      const ask = (o) => c.ask({ type: "transcribe", provider: "voice", model: "gpt-transcribe", audio, ...o });
      assert.deepEqual(await ask({}), { type: "transcript", text: "加一个重试", req: 1 });
      const [r] = stub.requests;
      assert.deepEqual([r.url, r.headers.authorization], ["/v1/audio/transcriptions", "Bearer voice-secret"]);
      assert.equal(r.body.get("model"), "gpt-transcribe");
      assert.equal(Buffer.from(await r.body.get("file").arrayBuffer()).toString("base64"), audio.data);

      const refused = async (o) => {
        const { type, message } = await ask(o);
        assert.equal(type, "error");
        return message;
      };
      assert.equal(await refused({ provider: "nobody" }), "there is no provider nobody");
      assert.equal(await refused({ provider: "claude" }), "claude has no speech to text: its API is Anthropic Messages");
      assert.equal(await refused({ provider: "anthropic" }), "anthropic has no speech to text: its API is Anthropic Messages");
      assert.equal(await refused({ provider: "locked" }), "the locked provider needs NO_SUCH_KEY");
      assert.equal(await refused({ model: undefined }), 'transcribe needs a non-empty string "model"');
      assert.match(await refused({ audio: { ...audio, media_type: "video/webm" } }), /^"audio" needs a "media_type": audio\/webm, /);
      assert.equal(await refused({ audio: { ...audio, data: "not base64" } }), '"audio" needs its bytes in base64 as "data"');
      assert.equal(await refused({ audio: { ...audio, data: "A".repeat(25 * 1024 * 1024 + 4) } }), "the recording is larger than 25 MB in base64");
      assert.equal(stub.requests.length, 1, "nothing that is refused is sent");
      await c.close();
    } finally {
      await stub.close();
    }
  });
});
