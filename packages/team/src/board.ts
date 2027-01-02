// One host owns the clock, the tool records and this in-memory evidence board.

/** A verbatim excerpt from a tool record, identified by a stable reference. */
export type Evidence = Readonly<{ ref: string; command: string; excerpt: string }>;

/** Pass this exact handle back to the board. All times are in milliseconds. */
export type Lease = Readonly<{ task: string; holder: string; leaseId: number; expiresAt: number }>;

/** Synchronous claims and submissions within one process. The host resolves references. */
export class EvidenceBoard {
  private leases = new Map<string, Lease>();
  private entries = new Map<string, Evidence[]>();
  private nextId = 0;

  constructor(
    private read: (ref: string) => { command: string; output: string } | undefined,
    private now = Date.now,
  ) {}

  /** Claim a task until expiry, or return undefined if another claim is live. */
  claim(task: string, holder: string, ttlMs: number): Lease | undefined {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError("Expected a positive TTL.");
    const now = this.now();
    const current = this.leases.get(task);
    if (current && current.expiresAt > now) return;
    const lease = Object.freeze({ task, holder, leaseId: ++this.nextId, expiresAt: now + ttlMs });
    this.leases.set(task, lease);
    return lease;
  }

  /** Throw if the host lost its claim during an asynchronous operation. */
  check(lease: Lease): void {
    if (this.leases.get(lease.task) !== lease || this.now() >= lease.expiresAt) throw new Error("Expired or stale lease.");
  }

  private verify({ ref, command, excerpt }: Evidence) {
    const record = this.read(ref);
    if (!record || record.command !== command || !record.output.includes(excerpt)) throw new Error(`Cannot verify evidence: ${ref}`);
  }

  /** Reject comments, unverifiable quotes and writes under an old lease. */
  submit(lease: Lease, evidence: Evidence): void {
    this.check(lease);
    const { ref, command, excerpt } = evidence;
    if (
      Object.keys(evidence).some((k) => !["ref", "command", "excerpt"].includes(k)) ||
      ![ref, command, excerpt].every((s) => typeof s === "string" && s.trim())
    ) {
      throw new TypeError("Expected only ref, command and excerpt.");
    }
    const entry = Object.freeze({ ref, command, excerpt });
    this.verify(entry);
    this.check(lease);
    const entries = this.entries.get(lease.task) ?? [];
    entries.push(entry);
    this.entries.set(lease.task, entries);
  }

  /** Recheck the original records before handing off the task. */
  evidence(task: string): Evidence[] {
    const entries = this.entries.get(task) ?? [];
    for (const entry of entries) this.verify(entry);
    return entries.slice();
  }

  /** Release only the current, unexpired claim. */
  release(lease: Lease): void {
    this.check(lease);
    this.leases.delete(lease.task);
  }

  /** A completed archive retires the owner even if its lease expired during the write. */
  releaseAfterArchive(lease: Lease): void {
    if (this.leases.get(lease.task) === lease) this.leases.delete(lease.task);
  }
}
