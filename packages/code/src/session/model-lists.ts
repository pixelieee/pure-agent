// The model lists of a session's providers: what a picker offers, and what is known about the current model.
import { createProvider, hasKey, type CustomProviders, type Env, type Provider } from "@pure-agent/ai";
import { cacheKey, readModelCache, writeModelCache, type ModelEntry } from "./model-cache.js";

/** A provider's answer about its models: its list, or the cached one when it gave none. */
type Answer = { list: ModelEntry[]; failed?: boolean };

/** What the lists are of now: it changes with /model and /provider. */
export interface ModelSource {
  /** The current provider: its name, and the one that the agent uses. */
  readonly name: string;
  readonly provider: Provider;
  /** The user's own providers. */
  readonly custom: CustomProviders;
  /** Whether lists may go to the disk cache. */
  readonly keep: boolean;
}

export class ModelLists {
  private catalog: Promise<ModelEntry[]> | null = null;
  private generation = 0;
  private known: ModelEntry[] = [];
  /** Each provider's own answer to the last all() call: its list, or the cached one when it gave none. */
  private asked = new Map<string, Promise<Answer>>();
  /** Counts the times that lists were put together: only the last one is published. */
  private round = 0;
  /** The providers that failed to answer. */
  private failed = new Set<string>();
  /** The endpoints that learn() asked. */
  private readonly learned = new Set<string>();

  /** `file`: where the lists are kept between runs, if anywhere. */
  constructor(
    private readonly file: string | undefined,
    private readonly env: Env,
    private readonly source: () => ModelSource,
  ) {}

  /** A provider was set up, maybe at another address: nothing is known any more, and everyone is asked again. */
  forget(): void {
    this.generation++;
    this.round++;
    this.catalog = null;
    this.known = [];
  }

  /**
   * The models of the current provider, and of OpenAI and the user's own providers when their keys are set, for the model picker and
   * the status line's context share. The lists from the last run come back at once when there are any (a cold
   * list call takes seconds); the providers are asked again in the background either way, once per run, and a
   * provider that fails to answer keeps its cached list. When the current provider failed to answer, or was not among
   * them (after a switch), those that failed or were not asked are asked again.
   */
  all(): Promise<ModelEntry[]> {
    if (this.catalog && this.asked.has(this.source().name) && !this.failed.has(this.source().name)) return this.catalog;
    const before = this.catalog ? this.asked : undefined; // after a setup everyone is asked again
    const round = ++this.round;
    const custom = Object.keys(this.source().custom).filter((n) => hasKey(n, this.env, this.source().custom));
    const names = [this.source().name, ...["openai", ...custom].filter((n) => n !== this.source().name)];
    const cache = readModelCache(this.file);
    const cached = names.flatMap((name) => cache[cacheKey(name, this.env, this.source().custom)] ?? []);
    // Each list goes into the cache as it comes. With nothing cached, the picker waits for the current provider's
    // list and then up to 3 s for the others; a slow one still lands in the cache for next time.
    const lists: ModelEntry[][] = names.map((name) => cache[cacheKey(name, this.env, this.source().custom)] ?? []);
    const failed = new Set<string>();
    this.asked = new Map(names.map((name) => [name, (!this.failed.has(name) && before?.get(name)) || this.ask(name)]));
    this.failed = new Set();
    const each = [...this.asked].map(async ([name, answer], i) => {
      const a = await answer;
      lists[i] = a.list;
      if (a.failed) failed.add(name);
    });
    const publish = (complete: boolean) => {
      // Setup finished meanwhile: whoever still waits gets the new lists.
      if (round !== this.round) return complete ? this.known : this.all();
      this.known = lists.flat();
      this.failed = failed;
      if (complete) this.catalog = Promise.resolve(this.known);
      return this.known;
    };
    const all = Promise.all(each).then(() => publish(true));
    const fresh = each[0].then(() => Promise.race([all, new Promise((r) => setTimeout(r, 3000).unref?.())])).then(() => publish(false));
    if (cached.length) this.known = cached;
    this.catalog = cached.length ? Promise.resolve(cached) : fresh;
    return this.catalog;
  }

  /** Ask one provider for its models, and cache them. */
  private async ask(name: string): Promise<Answer> {
    const gen = this.generation;
    const { keep } = this.source();
    const key = cacheKey(name, this.env, this.source().custom);
    const cached = readModelCache(this.file)[key] ?? [];
    try {
      const p = name === this.source().name ? this.source().provider : createProvider(name, this.env, this.source().custom);
      const list = ((await p?.listModels?.(AbortSignal.timeout(15_000))) ?? []).map((m): ModelEntry => ({ ...m, provider: name }));
      if (!list.length || gen !== this.generation) return { list: cached };
      // Read again: another provider's list may have come meanwhile.
      if (keep) writeModelCache(this.file, { ...readModelCache(this.file), [key]: list });
      return { list };
    } catch {
      return { list: cached, failed: true };
    }
  }

  /**
   * One provider's models. Unlike all(), it waits for that provider when the lists at hand have none of its models,
   * as after its setup, when only other providers' lists are cached. Empty when it gives no list. `from`: the lists at
   * hand, for a caller that has just got them.
   */
  async of(provider: string, from?: ModelEntry[]): Promise<ModelEntry[]> {
    const listed = (from ?? (await this.all())).filter((m) => m.provider === provider);
    const answer = this.asked.get(provider);
    if (listed.length || !answer) return listed;
    const gen = this.generation;
    const { list } = await answer;
    // Set up again meanwhile: the answer may be another endpoint's.
    if (gen !== this.generation) return this.of(provider);
    this.replace(provider, list);
    return list;
  }

  /** Take a provider's list as what is known of its models. */
  private replace(provider: string, list: ModelEntry[]): void {
    this.known = [...this.known.filter((m) => m.provider !== provider), ...list];
  }

  /** Take what the last run's list says about the current provider's models, unless `model` is known already. No request is made. */
  recall(model: string): void {
    if (this.info(model)) return;
    const { name, custom } = this.source();
    const cached = readModelCache(this.file)[cacheKey(name, this.env, custom)];
    if (cached?.length) this.replace(name, cached);
  }

  /**
   * Ask the current provider for its list, once and in the background, also when the last run's is there: that may be old.
   * For the modes that never call all().
   */
  learn(): void {
    const provider = this.source().name;
    const gen = this.generation;
    const endpoint = `${gen}:${provider}`;
    if (this.learned.has(endpoint)) return;
    this.learned.add(endpoint);
    const answer = (this.catalog && !this.failed.has(provider) && this.asked.get(provider)) || this.ask(provider);
    void answer.then(({ list }) => {
      if (list.length && gen === this.generation) this.replace(provider, list);
    });
  }

  /** What the lists say about a model, once they are in. */
  info(model: string, provider = this.source().name): ModelEntry | undefined {
    return this.known.find((m) => m.provider === provider && m.id === model);
  }
}
