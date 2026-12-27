// Speech to text over the OpenAI transcription API (`POST /audio/transcriptions`), which many compatible hosts offer too.
import type { Recording } from "../provider.js";
import { ProviderError } from "./errors.js";
import { forList, idleTimeout, json, send, type HttpOptions } from "./http.js";

/** The kinds of recording the API takes, with the file name ending by which it tells them apart. */
export const AUDIO_ENDINGS: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/flac": "flac",
};

/** The kind of recording that `mediaType` names, as AUDIO_ENDINGS has it; undefined for none of them. A browser adds the codec: "audio/webm;codecs=opus". */
export function audioKind(mediaType: string): string | undefined {
  const kind = mediaType.split(";", 1)[0]!.trim().toLowerCase();
  return Object.hasOwn(AUDIO_ENDINGS, kind) ? kind : undefined;
}

/** A long recording takes a while, and nothing comes back until all of it is written down. */
const ANSWER_MS = 180_000;
/** The most that is read of an answer, in bytes: the words of the longest recording are a small part of it. */
const MAX_ANSWER = 4 * 1024 * 1024;

/**
 * The whole body of an answer that is not a stream, as text. Throws a ProviderError when it breaks off, when nothing
 * comes for the idle timeout (see idleTimeout), or when it is too large.
 */
async function bodyOf(opts: HttpOptions, res: Response, signal: AbortSignal): Promise<string> {
  const idle = idleTimeout(opts);
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  let stalled = false;
  const stop = () => void reader?.cancel().catch(() => {});
  signal.addEventListener("abort", stop, { once: true });
  try {
    while (reader && !signal.aborted) {
      const timer = setTimeout(() => ((stalled = true), stop()), idle);
      const { done, value } = await reader.read().finally(() => clearTimeout(timer));
      if (stalled) throw new ProviderError(opts.provider, `the answer stalled (nothing for ${Math.round(idle / 1000)} s)`);
      if (done) break;
      size += value.length;
      if (size > MAX_ANSWER) throw new ProviderError(opts.provider, `the answer is larger than ${MAX_ANSWER / 1024 / 1024} MB`);
      text += decoder.decode(value, { stream: true });
    }
  } catch (err) {
    if (signal.aborted) throw signal.reason;
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(opts.provider, `the answer broke off (${err instanceof Error ? err.message : String(err)})`);
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
  if (signal.aborted) throw signal.reason;
  return text + decoder.decode();
}

/** What is said in a recording, in the words of `recording.model`; "" when nothing is. Throws a ProviderError. */
export async function transcribe(opts: HttpOptions, recording: Recording, signal: AbortSignal): Promise<string> {
  const { data, mediaType, model } = recording;
  const kind = audioKind(mediaType);
  if (!kind) throw new ProviderError(opts.provider, `cannot transcribe ${mediaType}`);
  const form = new FormData();
  form.set("file", new Blob([data as Uint8Array<ArrayBuffer>], { type: kind }), `recording.${AUDIO_ENDINGS[kind]}`);
  form.set("model", model);
  form.set("response_format", "json");
  const patient = { ...forList(opts), idleTimeoutMs: opts.idleTimeoutMs ?? ANSWER_MS };
  const res = await send(patient, "/audio/transcriptions", { form }, { signal, emit: () => {} });
  const answer = json<{ text?: unknown } | null>(opts, await bodyOf(opts, res, signal), "transcript");
  if (typeof answer?.text !== "string") throw new ProviderError(opts.provider, "unexpected transcript: it has no text");
  return answer.text.trim();
}
