// The system prompt of a conversation: the base, then the instruction files, the skills listing and the catalog of
// deferred tools as they were when the epoch began. A later change goes into the log and reaches the model from there,
// never as an edit to the prompt, so the provider's prompt cache holds.
import { diffCatalog, formatCatalog, type CatalogRecord, type DeferredEntry, type DeferredTools } from "./deferred.js";
import { diffInstructions, renderInstructions, type InstructionFile, type InstructionLoader, type InstructionsRecord } from "./instructions.js";
import type { LogEvent } from "./types.js";

/** One conversation's system prompt, and what is in effect after the changes since: it follows the log's events. */
export class SystemPrompt {
  /** The system prompt: the base, plus the conversation's instruction snapshot once there is one. */
  private system: string;
  /** The tail parts of the system prompt: the instruction snapshot, then the skills listing. */
  private instructionsTail = "";
  /** The skills listing in the system prompt: rendered at the start, and again for each epoch. */
  private skillListing: string;
  /** Instruction files in effect: the snapshot, with later changes applied. */
  private readonly instructionFiles = new Map<string, InstructionFile>();
  private instructionsStarted = false;
  /** The deferred-tools catalog in the system prompt, and the entries in effect (the catalog plus changes). */
  private catalogTail = "";
  private readonly catalogEntries = new Map<string, DeferredEntry>();
  private catalogStarted = false;

  /** `append`: AgentOptions.appendSystem now. */
  constructor(
    private readonly base: string,
    private readonly firstListing: string,
    private readonly append: () => string | undefined,
  ) {
    this.skillListing = firstListing;
    this.system = this.compose();
  }

  /** The system prompt in effect. */
  get text(): string {
    return this.system;
  }

  /** The system prompt of an epoch with this skills listing, for its size (without `appendSystem`). */
  epoch(skills: string): string {
    return [this.base, this.instructionsTail, skills, this.catalogTail].filter(Boolean).join("\n\n");
  }

  /** The instruction files in effect. */
  files(): InstructionFile[] {
    return [...this.instructionFiles.values()];
  }

  /** Back to the prompt of a conversation that has not started. */
  reset(): void {
    this.instructionFiles.clear();
    this.instructionsStarted = false;
    this.instructionsTail = "";
    this.catalogEntries.clear();
    this.catalogStarted = false;
    this.catalogTail = "";
    this.skillListing = this.firstListing;
    this.system = this.compose();
  }

  /** Take in an event of the log. */
  follow(e: LogEvent): void {
    if (e.type === "instructions") this.trackInstructions(e);
    if (e.type === "catalog") this.trackCatalog(e);
    if (e.type === "compaction" && e.ok) {
      // A new epoch: its own skills listing.
      this.skillListing = e.skills;
      this.system = this.compose();
    }
  }

  private compose(): string {
    return [this.base, this.instructionsTail, this.skillListing, this.catalogTail, this.append()?.trim()].filter(Boolean).join("\n\n");
  }

  /** Follow the deferred tools in effect; the start catalog sets the end of the system prompt. */
  private trackCatalog(e: CatalogRecord): void {
    if (e.reason === "start") {
      this.catalogEntries.clear();
      this.catalogStarted = true;
      this.catalogTail = formatCatalog(e.entries, e.instructions);
      this.system = this.compose();
    }
    for (const x of e.entries) this.catalogEntries.set(x.name, x);
    for (const n of e.removed ?? []) this.catalogEntries.delete(n);
  }

  /** Before each model turn: record the catalog on the first, a change when the set changed since. */
  loadCatalog(deferred: DeferredTools, record: (e: CatalogRecord) => void): void {
    let entries: DeferredEntry[];
    let instructions: { source: string; text: string }[];
    try {
      entries = deferred.list().map((e) => ({ name: e.name, description: e.description, ...(e.source ? { source: e.source } : {}) }));
      instructions = [...(deferred.instructions?.() ?? [])];
    } catch {
      // A source that fails to list never fails the run: it counts as empty until it lists again.
      if (this.catalogStarted) return;
      entries = [];
      instructions = [];
    }
    if (!this.catalogStarted) return record({ type: "catalog", reason: "start", entries, ...(instructions.length ? { instructions } : {}) });
    const diff = diffCatalog(this.catalogEntries, entries);
    if (diff.entries.length || diff.removed.length)
      record({ type: "catalog", reason: "change", entries: diff.entries, ...(diff.removed.length ? { removed: diff.removed } : {}) });
  }

  /** Follow the instruction files in effect; the start snapshot sets the system prompt's tail. */
  private trackInstructions(e: InstructionsRecord): void {
    if (e.reason === "start" || e.reason === "compact") {
      this.instructionFiles.clear();
      this.instructionsStarted = true;
      this.instructionsTail = renderInstructions(e);
      this.system = this.compose();
    }
    for (const f of e.files) this.instructionFiles.set(f.path, f);
    for (const p of e.removed ?? []) this.instructionFiles.delete(p);
  }

  /** At the start of a run: record the snapshot on the first, a change when files were edited since. */
  async loadInstructions(load: () => ReturnType<InstructionLoader>, record: (e: InstructionsRecord) => void): Promise<void> {
    let now: Awaited<ReturnType<InstructionLoader>>;
    try {
      now = await load();
    } catch (err) {
      // A loader that fails never fails the run.
      if (this.instructionsStarted) return;
      now = { files: [], skipped: [{ path: `(loader: ${err instanceof Error ? err.message : String(err)})`, reason: "unreadable" }] };
    }
    if (!this.instructionsStarted) return record({ type: "instructions", reason: "start", files: now.files, skipped: now.skipped });
    const diff = diffInstructions(this.instructionFiles, now);
    if (diff.files.length || diff.removed.length)
      record({
        type: "instructions",
        reason: "change",
        files: diff.files,
        skipped: now.skipped,
        ...(diff.removed.length ? { removed: diff.removed } : {}),
      });
  }
}
