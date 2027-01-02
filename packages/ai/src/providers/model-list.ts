// The model list of the OpenAI-style providers (`GET /models`).
import { ProviderError } from "./errors.js";
import { forList, json, MAX_LIST, send, type HttpOptions } from "./http.js";

/**
 * The endpoint's model list (`GET /models`), parsed. Throws a ProviderError also when the answer is too large, or is something else.
 */
export async function modelList<T>(opts: HttpOptions, signal: AbortSignal): Promise<T> {
  const res = await send(forList(opts), "/models", { method: "GET" }, { signal, emit: () => {} });
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    // Leaving the loop closes the connection.
    if (size > MAX_LIST) throw new ProviderError(opts.provider, `the model list is larger than ${MAX_LIST / 1024 / 1024} MB`);
    text += decoder.decode(chunk, { stream: true });
  }
  return json<T>(opts, text + decoder.decode(), "model list");
}
