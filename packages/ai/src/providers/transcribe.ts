// Speech to text over the OpenAI transcription API (`POST /audio/transcriptions`), which many compatible hosts offer too.
import type { Recording } from "../provider.js";
import { ProviderError } from "./errors.js";
import { forList, json, send, type HttpOptions } from "./http.js";

/** The kinds of recording the API takes, with the file name ending by which it tells them apart. */
export const AUDIO_ENDINGS: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/flac": "flac",
};

/** A long recording takes a while, and nothing comes back until all of it is written down. */
const ANSWER_MS = 180_000;

/** What is said in a recording, in the words of `recording.model`; "" when nothing is. Throws a ProviderError. */
export async function transcribe(opts: HttpOptions, recording: Recording, signal: AbortSignal): Promise<string> {
  const { data, mediaType, model } = recording;
  const ending = Object.hasOwn(AUDIO_ENDINGS, mediaType) ? AUDIO_ENDINGS[mediaType] : undefined;
  if (!ending) throw new ProviderError(opts.provider, `cannot transcribe ${mediaType}`);
  const form = new FormData();
  form.set("file", new Blob([data], { type: mediaType }), `recording.${ending}`);
  form.set("model", model);
  form.set("response_format", "json");
  const patient = { ...forList(opts), idleTimeoutMs: opts.idleTimeoutMs ?? ANSWER_MS };
  const res = await send(patient, "/audio/transcriptions", { form }, { signal, emit: () => {} });
  const answer = json<{ text?: unknown } | null>(opts, await res.text(), "transcript");
  if (typeof answer?.text !== "string") throw new ProviderError(opts.provider, "unexpected transcript: it has no text");
  return answer.text.trim();
}
