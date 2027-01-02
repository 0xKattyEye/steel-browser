import { randomBytes } from "node:crypto";
import type { CommandEffect } from "./errors.js";
import type { TabInfo } from "./tabs.js";

export type ExecutionState =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timeout"
  | "expired";

const FINAL_STATES = new Set<ExecutionState>([
  "completed",
  "failed",
  "cancelled",
  "timeout",
  "expired",
]);

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const OP_ID_CODES = (() => {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    table[i] = ALPHABET.charCodeAt(i % ALPHABET.length);
  }
  return table;
})();
const ENTROPY_POOL_SIZE = 1024;

export interface ErrorInfo {
  code: string;
  message: string;
  reason?: string;
}

export interface CommandResult {
  ok: boolean;
  effect: CommandEffect;
  error?: ErrorInfo;
  [field: string]: unknown;
}

export interface Execution {
  id: string;
  key: string | null;
  afterKey: string | null;
  aliases: string[];
  headerKey: boolean;
  hash: string;
  mutating: boolean;
  after?: string;
  afterIssuedAt?: number;
  afterOperation?: Operation;
  state: ExecutionState;
  effect: CommandEffect;
  results: CommandResult[];
  ran: number;
  error?: ErrorInfo;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  next?: string;
  epochChanged?: boolean;
  bumped: boolean;
  bodySize?: number;
  tab?: string;
  page?: TabInfo | null;
  observe?: Record<string, unknown>;
  bodyExpired: boolean;
}

export interface Operation {
  issuedAt: number;
  epoch: number;
  executionId?: string;
  executionOpen: boolean;
}

export interface RecordLimits {
  operationTtlMs: number;
  keyRecordTtlMs: number;
  afterGraceMs: number;
  bodyTtlMs: number;
  maxRecords: number;
  maxOperations: number;
  maxLooseRecords: number;
  maxBodyBytes: number;
  protectedMs: number;
}

export const DEFAULT_RECORD_LIMITS: RecordLimits = {
  operationTtlMs: 60 * 60_000,
  keyRecordTtlMs: 60 * 60_000,
  afterGraceMs: 60 * 60_000,
  bodyTtlMs: 10 * 60_000,
  maxRecords: 8192,
  maxOperations: 16_384,
  maxLooseRecords: 256,
  maxBodyBytes: 64 * 1024 * 1024,
  protectedMs: 5 * 60_000,
};

export function isFinal(state: ExecutionState): boolean {
  return FINAL_STATES.has(state);
}

// Bit flags packed into ExecutionMeta.flags
const FLAG_FINAL = 1;
const FLAG_ENQUEUED_FINAL = 2;
const FLAG_BODY_TRACKED = 4;
const FLAG_IN_BODY_LIST = 8;
const FLAG_IN_KEYED_LIST = 16;
const FLAG_IN_LOOSE_LIST = 32;
const FLAG_REMOVED = 64;
const FLAG_NON_HEADER_AFTER = 128;
const FLAG_BODY_COUNTED = 256;
const FLAG_KEYED_COUNTED = 512;
const FLAG_KEYED_HAS_AFTER = 1024;
const FLAG_BODY_NEEDS_EXPIRE = 2048;

const GET_META = Symbol("records.meta");

interface ExecutionMeta {
  readonly records: Records;
  readonly execution: ExecutionRecord;
  state: ExecutionState;
  finishedAt: number | undefined;
  bodyExpiryAt: number;
  keyedExpiryAt: number;
  seq: number;
  flags: number;
  // Intrusive doubly-linked list pointers (zero tombstones, O(1) unlink)
  bodyPrev: ExecutionMeta | null;
  bodyNext: ExecutionMeta | null;
  keyedPrev: ExecutionMeta | null;
  keyedNext: ExecutionMeta | null;
  loosePrev: ExecutionMeta | null;
  looseNext: ExecutionMeta | null;
  // Intrusive singly-linked pending-finalization queue
  finalNext: ExecutionMeta | null;
  pendingExpireNext: ExecutionMeta | null;
}

class ExecutionRecord implements Execution {
  #meta: ExecutionMeta;

  id: string;
  key: string | null;
  afterKey: string | null;
  aliases: string[];
  headerKey: boolean;
  hash: string;
  mutating: boolean;
  after?: string;
  afterIssuedAt?: number;
  afterOperation?: Operation;
  effect: CommandEffect;
  results: CommandResult[];
  ran: number;
  error?: ErrorInfo;
  createdAt: number;
  startedAt?: number;
  next?: string;
  epochChanged?: boolean;
  bumped: boolean;
  bodySize?: number;
  tab?: string;
  page?: TabInfo | null;
  observe?: Record<string, unknown>;
  bodyExpired: boolean;

  constructor(
    records: Records,
    id: string,
    createdAt: number,
    seq: number,
    input: {
      key: string | null;
      afterKey?: string | null;
      headerKey?: boolean;
      hash: string;
      mutating: boolean;
      after?: string;
    },
    afterOp: Operation | undefined,
  ) {
    this.#meta = {
      records,
      execution: this,
      state: "queued",
      finishedAt: undefined,
      bodyExpiryAt: Infinity,
      keyedExpiryAt: Infinity,
      seq,
      flags: 0,
      bodyPrev: null,
      bodyNext: null,
      keyedPrev: null,
      keyedNext: null,
      loosePrev: null,
      looseNext: null,
      finalNext: null,
      pendingExpireNext: null,
    };
    this.id = id;
    this.key = input.key;
    this.afterKey = input.afterKey ?? null;
    this.aliases = [];
    this.headerKey = input.headerKey === true;
    this.hash = input.hash;
    this.mutating = input.mutating;
    this.after = input.after;
    this.afterIssuedAt = afterOp?.issuedAt;
    this.afterOperation = afterOp;
    this.effect = "none";
    this.results = [];
    this.ran = 0;
    this.createdAt = createdAt;
    this.bumped = false;
    this.bodyExpired = false;
  }

  get state(): ExecutionState {
    return this.#meta.state;
  }

  set state(next: ExecutionState) {
    const meta = this.#meta;
    const prev = meta.state;
    if (prev === next) {
      return;
    }
    const wasFinal = (meta.flags & FLAG_FINAL) !== 0;
    const nowFinal = FINAL_STATES.has(next);
    meta.state = next;
    if (nowFinal) {
      meta.flags |= FLAG_FINAL;
    } else {
      meta.flags &= ~FLAG_FINAL;
    }
    const records = meta.records;
    if (!wasFinal && nowFinal) {
      if ((meta.flags & (FLAG_ENQUEUED_FINAL | FLAG_REMOVED)) === 0) {
        meta.flags |= FLAG_ENQUEUED_FINAL;
        records.pushNewlyFinal(meta);
      }
    } else if (wasFinal && !nowFinal) {
      records.onExecutionUnfinalized(meta);
    } else if (wasFinal && nowFinal) {
      if (next === "expired") {
        records.onExecutionExpired(meta);
      } else if (prev === "expired") {
        records.onExecutionUnexpired(meta);
      }
    }
  }

  get finishedAt(): number | undefined {
    return this.#meta.finishedAt;
  }

  set finishedAt(value: number | undefined) {
    const meta = this.#meta;
    const prev = meta.finishedAt;
    if (prev === value) {
      return;
    }
    meta.finishedAt = value;
    if (
      prev !== undefined &&
      (meta.flags & FLAG_FINAL) !== 0 &&
      (meta.flags & FLAG_REMOVED) === 0
    ) {
      meta.records.onFinishedAtMutated(meta);
    }
  }

  /** @internal */
  [GET_META](): ExecutionMeta {
    return this.#meta;
  }

  toJSON(): Record<string, unknown> {
    return {
      id: this.id,
      key: this.key,
      afterKey: this.afterKey,
      aliases: this.aliases,
      headerKey: this.headerKey,
      hash: this.hash,
      mutating: this.mutating,
      after: this.after,
      afterIssuedAt: this.afterIssuedAt,
      afterOperation: this.afterOperation,
      state: this.#meta.state,
      effect: this.effect,
      results: this.results,
      ran: this.ran,
      error: this.error,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      finishedAt: this.#meta.finishedAt,
      next: this.next,
      epochChanged: this.epochChanged,
      bumped: this.bumped,
      bodySize: this.bodySize,
      tab: this.tab,
      page: this.page,
      observe: this.observe,
      bodyExpired: this.bodyExpired,
    };
  }
}

interface OperationEntry {
  id: string;
  op: Operation;
  queued: boolean;
  next: OperationEntry | null;
}

function measureHolder(holder: Record<string, unknown>): number {
  let size = 0;
  const snapshot = holder.snapshot;
  if (typeof snapshot === "string") {
    size += snapshot.length;
  } else if (snapshot !== undefined) {
    size += JSON.stringify(snapshot).length;
  }
  const data = holder.data;
  if (typeof data === "string") {
    size += data.length;
  } else if (data !== undefined) {
    size += JSON.stringify(data).length;
  }
  const diff = holder.diff;
  if (typeof diff === "string") {
    size += diff.length;
  } else if (diff !== undefined) {
    size += JSON.stringify(diff).length;
  }
  const value = holder.value;
  if (typeof value === "string") {
    size += value.length;
  } else if (value !== undefined) {
    size += JSON.stringify(value).length;
  }
  return size;
}

export class Records {
  epoch = 0;
  private watermark = 0;
  private nextSeq = 0;
  private readonly executions = new Map<string, Execution>();
  private readonly keys = new Map<string, string>();
  private readonly operations = new Map<string, OperationEntry>();
  private readonly listeners = new Map<string, Set<() => void>>();

  // Intrusive singly-linked pending-finalization list (zero array allocations)
  private newlyFinalHead: ExecutionMeta | null = null;
  private newlyFinalTail: ExecutionMeta | null = null;

  // Intrusive singly-linked monotonic operation queue (O(1) push/pop, zero resizing)
  private opHead: OperationEntry | null = null;
  private opTail: OperationEntry | null = null;
  private opMonotonic = true;
  private lastOpIssuedAt = -Infinity;
  private deferredBoundHead: OperationEntry | null = null;

  // Intrusive doubly-linked monotonic body-expiry list (O(1) unlink, zero tombstones)
  private bodyHead: ExecutionMeta | null = null;
  private bodyTail: ExecutionMeta | null = null;
  private bodyMonotonic = true;
  private lastBodyFinishedAt = -Infinity;
  private unexpiredBodyCount = 0;
  private pendingBodyExpiryHead: ExecutionMeta | null = null;

  // Intrusive doubly-linked monotonic keyed-execution expiry list (O(1) unlink, zero tombstones)
  private keyedHead: ExecutionMeta | null = null;
  private keyedTail: ExecutionMeta | null = null;
  private keyedMonotonic = true;
  private lastKeyedExpiryAt = -Infinity;
  private keyedActiveCount = 0;

  // Intrusive doubly-linked loose-execution list in creation order (O(1) eviction)
  private looseHead: ExecutionMeta | null = null;
  private looseTail: ExecutionMeta | null = null;
  private looseCount = 0;
  private looseSeqMonotonic = true;
  private lastLooseSeq = -1;
  private nonHeaderAfterCount = 0;
  private keyedHasAfterCount = 0;

  // Exact incremental sum of live final non-expired body sizes
  private totalBodyBytes = 0;

  // Instance-local CSPRNG entropy pool for operation token generation
  private entropyPool: Buffer = Buffer.alloc(0);
  private entropyOffset = 0;

  constructor(
    private readonly limits: RecordLimits,
    private readonly now: () => number,
    private readonly counters: { executions: number } = { executions: 0 },
  ) {}

  /** @internal */
  pushNewlyFinal(meta: ExecutionMeta): void {
    meta.finalNext = null;
    if (this.newlyFinalTail !== null) {
      this.newlyFinalTail.finalNext = meta;
    } else {
      this.newlyFinalHead = meta;
    }
    this.newlyFinalTail = meta;
  }

  /** @internal */
  onExecutionUnfinalized(meta: ExecutionMeta): void {
    meta.flags &= ~FLAG_ENQUEUED_FINAL;
    if ((meta.flags & FLAG_BODY_TRACKED) !== 0) {
      this.totalBodyBytes -= meta.execution.bodySize ?? 0;
      meta.flags &= ~FLAG_BODY_TRACKED;
    }
    if ((meta.flags & FLAG_BODY_COUNTED) !== 0) {
      meta.flags &= ~FLAG_BODY_COUNTED;
      this.unexpiredBodyCount--;
    }
    this.unlinkBody(meta);
    this.unlinkKeyed(meta);
    this.unlinkLoose(meta);
    this.bodyMonotonic = false;
    this.keyedMonotonic = false;
  }

  /** @internal */
  onExecutionExpired(meta: ExecutionMeta): void {
    this.unlinkKeyed(meta);
    if ((meta.flags & FLAG_REMOVED) === 0) {
      this.enqueueLoose(meta);
    }
  }

  /** @internal */
  onExecutionUnexpired(meta: ExecutionMeta): void {
    this.unlinkLoose(meta);
    if ((meta.flags & FLAG_REMOVED) === 0 && meta.execution.key) {
      this.enqueueKeyed(meta);
    }
  }

  /** @internal */
  onFinishedAtMutated(meta: ExecutionMeta): void {
    this.bodyMonotonic = false;
    if (meta.execution.key && meta.state !== "expired") {
      this.keyedMonotonic = false;
    }
  }

  create(input: {
    key: string | null;
    afterKey?: string | null;
    headerKey?: boolean;
    hash: string;
    mutating: boolean;
    after?: string;
  }): Execution {
    const afterOpEntry = input.after ? this.operations.get(input.after) : undefined;
    const afterOp = afterOpEntry?.op;
    const execution = new ExecutionRecord(
      this,
      `x-${++this.counters.executions}`,
      this.now(),
      ++this.nextSeq,
      input,
      afterOp,
    );
    this.executions.set(execution.id, execution);
    if (input.key) {
      this.keys.set(input.key, execution.id);
    }
    if (input.afterKey) {
      this.keys.set(input.afterKey, execution.id);
    }
    return execution;
  }

  get(id: string): Execution | undefined {
    return this.executions.get(id);
  }

  byKey(key: string): Execution | undefined {
    const id = this.keys.get(key);
    return id ? this.executions.get(id) : undefined;
  }

  link(key: string, execution: Execution) {
    this.keys.set(key, execution.id);
    execution.aliases.push(key);
    const wasHeader = execution.headerKey;
    execution.headerKey = true;
    if (!wasHeader && execution.after && execution instanceof ExecutionRecord) {
      const meta = execution[GET_META]();
      if ((meta.flags & FLAG_NON_HEADER_AFTER) !== 0) {
        this.nonHeaderAfterCount--;
        meta.flags &= ~FLAG_NON_HEADER_AFTER;
      }
      if ((meta.flags & FLAG_FINAL) !== 0 && (meta.flags & FLAG_REMOVED) === 0) {
        this.keyedMonotonic = false;
      }
    }
  }

  forget(execution: Execution) {
    const id = execution.id;
    const key = execution.key;
    if (key && this.keys.get(key) === id) {
      this.keys.delete(key);
    }
    const afterKey = execution.afterKey;
    if (afterKey && this.keys.get(afterKey) === id) {
      this.keys.delete(afterKey);
    }
    const aliases = execution.aliases;
    for (let i = 0; i < aliases.length; i++) {
      const alias = aliases[i];
      if (this.keys.get(alias) === id) {
        this.keys.delete(alias);
      }
    }
  }

  full(): boolean {
    return this.executions.size >= this.limits.maxRecords;
  }

  issue(execution?: Execution): string {
    let pool = this.entropyPool;
    let offset = this.entropyOffset;
    if (offset + 10 > pool.length) {
      pool = randomBytes(ENTROPY_POOL_SIZE);
      this.entropyPool = pool;
      offset = 0;
    }
    this.entropyOffset = offset + 10;
    const id = `op_${String.fromCharCode(
      OP_ID_CODES[pool[offset]],
      OP_ID_CODES[pool[offset + 1]],
      OP_ID_CODES[pool[offset + 2]],
      OP_ID_CODES[pool[offset + 3]],
      OP_ID_CODES[pool[offset + 4]],
      OP_ID_CODES[pool[offset + 5]],
      OP_ID_CODES[pool[offset + 6]],
      OP_ID_CODES[pool[offset + 7]],
      OP_ID_CODES[pool[offset + 8]],
      OP_ID_CODES[pool[offset + 9]],
    )}`;
    const issuedAt = this.now();
    if (issuedAt < this.lastOpIssuedAt) {
      this.opMonotonic = false;
    } else {
      this.lastOpIssuedAt = issuedAt;
    }
    const op: Operation = {
      issuedAt,
      epoch: this.epoch,
      executionId: execution?.id,
      executionOpen: execution !== undefined && !isFinal(execution.state),
    };
    const entry: OperationEntry = { id, op, queued: false, next: null };
    this.operations.set(id, entry);
    if (this.opMonotonic) {
      entry.queued = true;
      if (this.opTail !== null) {
        this.opTail.next = entry;
      } else {
        this.opHead = entry;
      }
      this.opTail = entry;
    }
    return id;
  }

  valid(operation: string): boolean {
    const entry = this.operations.get(operation);
    if (!entry) {
      return false;
    }
    if (this.bound(entry.op)) {
      return true;
    }
    return (
      entry.op.issuedAt >= this.watermark &&
      this.now() - entry.op.issuedAt < this.limits.operationTtlMs
    );
  }

  relieve() {
    this.removeStale();
    if (!this.full()) {
      return;
    }
    const now = this.now();
    const protectedCutoff = now - this.limits.protectedMs;
    if (protectedCutoff > this.watermark) {
      this.watermark = protectedCutoff;
    }
    this.pruneOperationsBefore(this.watermark);
    this.removeStale();
    if (this.full()) {
      this.removePastKeys(now);
    }
  }

  epochChangedSince(execution: Execution): boolean {
    const entry = execution.afterOperation;
    if (!entry) {
      return true;
    }
    const owner = entry.executionId ? this.executions.get(entry.executionId) : undefined;
    const expected = entry.epoch + (entry.executionOpen && owner?.bumped ? 1 : 0);
    return this.epoch !== expected;
  }

  bump(execution?: Execution) {
    this.epoch++;
    if (execution) {
      execution.bumped = true;
    }
  }

  changed(execution: Execution) {
    const listeners = this.listeners.get(execution.id);
    if (!listeners) {
      return;
    }
    this.listeners.delete(execution.id);
    for (const listener of listeners) {
      listener();
    }
  }

  waitForChange(execution: Execution, until: number): Promise<void> {
    const remaining = until - this.now();
    if (remaining <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const listeners = this.listeners.get(execution.id) ?? new Set();
      this.listeners.set(execution.id, listeners);
      const done = () => {
        clearTimeout(timer);
        listeners.delete(done);
        if (listeners.size === 0 && this.listeners.get(execution.id) === listeners) {
          this.listeners.delete(execution.id);
        }
        resolve();
      };
      const timer = setTimeout(done, remaining);
      listeners.add(done);
    });
  }

  sweep() {
    const now = this.now();
    const opCutoff = now - this.limits.operationTtlMs;
    if (opCutoff > this.watermark) {
      this.watermark = opCutoff;
    }

    // O(1) steady-state fast path: zero scans, zero allocations.
    if (
      this.newlyFinalHead === null &&
      (!this.opMonotonic
        ? this.operations.size === 0
        : (this.opHead === null || this.opHead.op.issuedAt >= this.watermark) &&
          (this.deferredBoundHead === null || !this.hasExpiredDeferredOps())) &&
      (!this.bodyMonotonic
        ? this.unexpiredBodyCount === 0
        : (this.bodyHead === null || this.bodyHead.bodyExpiryAt >= now) &&
          this.pendingBodyExpiryHead === null) &&
      (!this.keyedMonotonic
        ? this.keyedActiveCount === 0
        : this.keyedHead === null || this.keyedHead.keyedExpiryAt >= now) &&
      this.looseCount <= this.limits.maxLooseRecords &&
      this.totalBodyBytes <= this.limits.maxBodyBytes &&
      (this.operations.size <= this.limits.maxOperations ||
        (this.opMonotonic &&
          (this.opHead === null || this.opHead.op.issuedAt > now - this.limits.protectedMs) &&
          this.deferredBoundHead === null))
    ) {
      return;
    }

    // 1. Expire operations past operationTtlMs.
    if (this.opMonotonic) {
      if (
        (this.opHead !== null && this.opHead.op.issuedAt < this.watermark) ||
        (this.deferredBoundHead !== null && this.hasExpiredDeferredOps())
      ) {
        this.pruneOperationsBefore(this.watermark);
      }
    } else if (this.operations.size > 0) {
      this.pruneOperationsFullScan();
    }

    // 2. Settle any newly finalized executions so watermarks, looseCount, and
    //    totalBodyBytes accurately reflect external state transitions.
    if (this.newlyFinalHead !== null) {
      this.settleNewlyFinal(now, true);
    }

    if (this.pendingBodyExpiryHead !== null) {
      this.flushPendingBodyExpiries(now);
    }

    // 3. Expire bodies past bodyTtlMs.
    if (this.bodyMonotonic) {
      if (this.bodyHead !== null && this.bodyHead.bodyExpiryAt < now) {
        this.expireBodiesList(now);
      }
    } else if (this.unexpiredBodyCount > 0) {
      this.expireBodiesFullScan(now);
    }

    // 4. Expire keyed executions past keyRecordTtlMs / afterGraceMs.
    if (this.keyedMonotonic) {
      if (this.keyedHead !== null && this.keyedHead.keyedExpiryAt < now) {
        this.expireKeyedList(now);
      }
    } else if (this.keyedActiveCount > 0) {
      this.expireKeyedFullScan(now);
    }

    // 5. Enforce maxLooseRecords.
    if (this.looseCount > this.limits.maxLooseRecords) {
      this.evictExcessLoose();
    }

    // 6. Enforce maxBodyBytes.
    if (this.totalBodyBytes > this.limits.maxBodyBytes) {
      this.evictExcessBodies();
    }

    // 7. Enforce maxOperations (respecting protectedMs).
    if (this.operations.size > this.limits.maxOperations) {
      const protectedCutoff = now - this.limits.protectedMs;
      if (this.opMonotonic) {
        this.pruneOperationsForCap(protectedCutoff);
      } else {
        this.pruneOperationsForCapFullScan(protectedCutoff);
      }
    }
  }

  private enqueueBody(meta: ExecutionMeta): void {
    const finishedAt = meta.finishedAt ?? meta.execution.createdAt;
    meta.bodyExpiryAt = finishedAt + this.limits.bodyTtlMs;
    if (this.unexpiredBodyCount === 0) {
      this.bodyMonotonic = true;
      this.lastBodyFinishedAt = finishedAt;
    } else if (finishedAt < this.lastBodyFinishedAt) {
      this.bodyMonotonic = false;
    } else {
      this.lastBodyFinishedAt = finishedAt;
    }
    if ((meta.flags & FLAG_BODY_COUNTED) === 0) {
      meta.flags |= FLAG_BODY_COUNTED;
      this.unexpiredBodyCount++;
    }
    if (!this.bodyMonotonic || (meta.flags & FLAG_IN_BODY_LIST) !== 0) {
      return;
    }
    meta.flags |= FLAG_IN_BODY_LIST;
    meta.bodyPrev = this.bodyTail;
    meta.bodyNext = null;
    if (this.bodyTail !== null) {
      this.bodyTail.bodyNext = meta;
    } else {
      this.bodyHead = meta;
    }
    this.bodyTail = meta;
  }

  private unlinkBody(meta: ExecutionMeta): void {
    if ((meta.flags & FLAG_IN_BODY_LIST) !== 0) {
      meta.flags &= ~FLAG_IN_BODY_LIST;
      const prev = meta.bodyPrev;
      const next = meta.bodyNext;
      if (prev !== null) {
        prev.bodyNext = next;
      } else {
        this.bodyHead = next;
      }
      if (next !== null) {
        next.bodyPrev = prev;
      } else {
        this.bodyTail = prev;
      }
      meta.bodyPrev = null;
      meta.bodyNext = null;
    }
  }

  private enqueueKeyed(meta: ExecutionMeta): void {
    const expiryAt = this.computeKeyedExpiryAt(
      meta.execution,
      meta.finishedAt ?? meta.execution.createdAt,
    );
    meta.keyedExpiryAt = expiryAt;
    if (this.keyedActiveCount === 0) {
      this.keyedMonotonic = true;
      this.lastKeyedExpiryAt = expiryAt;
    } else if (expiryAt < this.lastKeyedExpiryAt) {
      this.keyedMonotonic = false;
    } else {
      this.lastKeyedExpiryAt = expiryAt;
    }
    if (
      meta.execution.after &&
      !meta.execution.headerKey &&
      (meta.flags & FLAG_NON_HEADER_AFTER) === 0
    ) {
      meta.flags |= FLAG_NON_HEADER_AFTER;
      this.nonHeaderAfterCount++;
    }
    if (meta.execution.after && (meta.flags & FLAG_KEYED_HAS_AFTER) === 0) {
      meta.flags |= FLAG_KEYED_HAS_AFTER;
      this.keyedHasAfterCount++;
    }
    if ((meta.flags & (FLAG_IN_KEYED_LIST | FLAG_KEYED_COUNTED)) === 0) {
      meta.flags |= FLAG_KEYED_COUNTED;
      this.keyedActiveCount++;
    }
    if (!this.keyedMonotonic) {
      return;
    }
    if ((meta.flags & FLAG_IN_KEYED_LIST) === 0) {
      meta.flags |= FLAG_IN_KEYED_LIST;
      meta.keyedPrev = this.keyedTail;
      meta.keyedNext = null;
      if (this.keyedTail !== null) {
        this.keyedTail.keyedNext = meta;
      } else {
        this.keyedHead = meta;
      }
      this.keyedTail = meta;
    }
  }

  private unlinkKeyed(meta: ExecutionMeta): void {
    if ((meta.flags & FLAG_IN_KEYED_LIST) !== 0) {
      meta.flags &= ~FLAG_IN_KEYED_LIST;
      const prev = meta.keyedPrev;
      const next = meta.keyedNext;
      if (prev !== null) {
        prev.keyedNext = next;
      } else {
        this.keyedHead = next;
      }
      if (next !== null) {
        next.keyedPrev = prev;
      } else {
        this.keyedTail = prev;
      }
      meta.keyedPrev = null;
      meta.keyedNext = null;
    }
    if ((meta.flags & FLAG_KEYED_COUNTED) !== 0) {
      meta.flags &= ~FLAG_KEYED_COUNTED;
      this.keyedActiveCount--;
    }
    if ((meta.flags & FLAG_NON_HEADER_AFTER) !== 0) {
      this.nonHeaderAfterCount--;
      meta.flags &= ~FLAG_NON_HEADER_AFTER;
    }
    if ((meta.flags & FLAG_KEYED_HAS_AFTER) !== 0) {
      this.keyedHasAfterCount--;
      meta.flags &= ~FLAG_KEYED_HAS_AFTER;
    }
  }

  private enqueueLoose(meta: ExecutionMeta): void {
    if ((meta.flags & FLAG_IN_LOOSE_LIST) !== 0) {
      return;
    }
    meta.flags |= FLAG_IN_LOOSE_LIST;
    this.looseCount++;
    if (meta.seq < this.lastLooseSeq) {
      this.looseSeqMonotonic = false;
    } else {
      this.lastLooseSeq = meta.seq;
    }
    meta.loosePrev = this.looseTail;
    meta.looseNext = null;
    if (this.looseTail !== null) {
      this.looseTail.looseNext = meta;
    } else {
      this.looseHead = meta;
    }
    this.looseTail = meta;
  }

  private unlinkLoose(meta: ExecutionMeta): void {
    if ((meta.flags & FLAG_IN_LOOSE_LIST) === 0) {
      return;
    }
    meta.flags &= ~FLAG_IN_LOOSE_LIST;
    this.looseCount--;
    const prev = meta.loosePrev;
    const next = meta.looseNext;
    if (prev !== null) {
      prev.looseNext = next;
    } else {
      this.looseHead = next;
    }
    if (next !== null) {
      next.loosePrev = prev;
    } else {
      this.looseTail = prev;
    }
    meta.loosePrev = null;
    meta.looseNext = null;
  }

  private flushPendingBodyExpiries(now: number): void {
    let node = this.pendingBodyExpiryHead;
    this.pendingBodyExpiryHead = null;
    const bodyTtlMs = this.limits.bodyTtlMs;
    while (node !== null) {
      const next = node.pendingExpireNext;
      node.pendingExpireNext = null;
      if (
        (node.flags & (FLAG_REMOVED | FLAG_FINAL)) === FLAG_FINAL &&
        !node.execution.bodyExpired
      ) {
        const finishedAt = node.finishedAt ?? node.execution.createdAt;
        if (now - finishedAt > bodyTtlMs) {
          this.dropBodiesMeta(node);
        } else {
          // finishedAt moved forward before sweep(); re-check on next sweep
          this.bodyMonotonic = false;
        }
      }
      node = next;
    }
  }

  private settleNewlyFinal(now: number, dropExpiredBodies: boolean) {
    const bodyTtlMs = this.limits.bodyTtlMs;
    let node = this.newlyFinalHead;
    this.newlyFinalHead = null;
    this.newlyFinalTail = null;

    while (node !== null) {
      const next = node.finalNext;
      node.finalNext = null;
      const execution = node.execution;
      if ((node.flags & FLAG_REMOVED) === 0 && (node.flags & FLAG_FINAL) !== 0) {
        const finishedAt = node.finishedAt ?? execution.createdAt;
        if (!execution.bodyExpired && now - finishedAt > bodyTtlMs) {
          if (dropExpiredBodies) {
            this.dropBodiesMeta(node);
          } else {
            if ((node.flags & FLAG_BODY_COUNTED) === 0) {
              node.flags |= FLAG_BODY_COUNTED;
              this.unexpiredBodyCount++;
            }
            node.pendingExpireNext = this.pendingBodyExpiryHead;
            this.pendingBodyExpiryHead = node;
          }
        }

        const isLoose = !execution.key || node.state === "expired";
        if (isLoose) {
          this.enqueueLoose(node);
        } else {
          this.enqueueKeyed(node);
        }

        if (!execution.bodyExpired) {
          const size = execution.bodySize ?? this.measure(execution);
          execution.bodySize = size;
          this.totalBodyBytes += size;
          node.flags |= FLAG_BODY_TRACKED;
          this.enqueueBody(node);
        }
      }
      node = next;
    }
  }

  private pruneOperationsBefore(cutoff: number) {
    if (this.opMonotonic) {
      let node = this.opHead;
      while (node !== null) {
        if (!node.queued || this.operations.get(node.id) !== node) {
          node = node.next;
          continue;
        }
        if (node.op.issuedAt >= cutoff) {
          break;
        }
        const next = node.next;
        if (this.bound(node.op)) {
          node.next = this.deferredBoundHead;
          this.deferredBoundHead = node;
        } else {
          node.queued = false;
          this.operations.delete(node.id);
        }
        node = next;
      }
      this.opHead = node;
      if (node === null) {
        this.opTail = null;
      }
      if (this.deferredBoundHead !== null) {
        this.pruneDeferredBoundOps(cutoff);
      }
      return;
    }
    this.pruneOperationsFullScan();
  }

  private pruneOperationsFullScan() {
    const cutoff = this.watermark;
    for (const [id, entry] of this.operations) {
      if (entry.op.issuedAt < cutoff && !this.bound(entry.op)) {
        entry.queued = false;
        this.operations.delete(id);
      }
    }
  }

  private hasExpiredDeferredOps(): boolean {
    const cutoff = this.watermark;
    let node = this.deferredBoundHead;
    while (node !== null) {
      if (!node.queued || node.op.issuedAt < cutoff) {
        return true;
      }
      node = node.next;
    }
    return false;
  }

  private pruneDeferredBoundOps(cutoff: number) {
    let keptHead: OperationEntry | null = null;
    let node = this.deferredBoundHead;
    while (node !== null) {
      const next = node.next;
      if (!node.queued || this.operations.get(node.id) !== node) {
        node = next;
        continue;
      }
      if (node.op.issuedAt < cutoff && !this.bound(node.op)) {
        node.queued = false;
        this.operations.delete(node.id);
      } else {
        node.next = keptHead;
        keptHead = node;
      }
      node = next;
    }
    this.deferredBoundHead = keptHead;
  }

  private pruneOperationsForCap(protectedCutoff: number) {
    let node = this.opHead;
    while (node !== null && this.operations.size > this.limits.maxOperations) {
      if (!node.queued || this.operations.get(node.id) !== node) {
        node = node.next;
        continue;
      }
      if (node.op.issuedAt > protectedCutoff) {
        break;
      }
      const next = node.next;
      if (this.bound(node.op)) {
        node.next = this.deferredBoundHead;
        this.deferredBoundHead = node;
      } else {
        node.queued = false;
        this.operations.delete(node.id);
      }
      node = next;
    }
    this.opHead = node;
    if (node === null) {
      this.opTail = null;
    }
    if (this.deferredBoundHead !== null && this.operations.size > this.limits.maxOperations) {
      let keptHead: OperationEntry | null = null;
      let d: OperationEntry | null = this.deferredBoundHead;
      while (d !== null) {
        const next: OperationEntry | null = d.next;
        if (!d.queued || this.operations.get(d.id) !== d) {
          d = next;
          continue;
        }
        if (
          this.operations.size > this.limits.maxOperations &&
          d.op.issuedAt <= protectedCutoff &&
          !this.bound(d.op)
        ) {
          d.queued = false;
          this.operations.delete(d.id);
        } else {
          d.next = keptHead;
          keptHead = d;
        }
        d = next;
      }
      this.deferredBoundHead = keptHead;
    }
  }

  private pruneOperationsForCapFullScan(protectedCutoff: number) {
    for (const [id, entry] of this.operations) {
      if (this.operations.size <= this.limits.maxOperations) {
        break;
      }
      if (entry.op.issuedAt <= protectedCutoff && !this.bound(entry.op)) {
        entry.queued = false;
        this.operations.delete(id);
      }
    }
  }

  private computeKeyedExpiryAt(execution: Execution, finishedAt: number): number {
    const keyExpiry = finishedAt + this.limits.keyRecordTtlMs;
    if (!execution.after) {
      return keyExpiry;
    }
    const issuedAt = execution.afterIssuedAt ?? execution.createdAt;
    const afterExpiry = issuedAt + this.limits.operationTtlMs + this.limits.afterGraceMs;
    return execution.headerKey ? (keyExpiry > afterExpiry ? keyExpiry : afterExpiry) : afterExpiry;
  }

  private isKeyedExpired(meta: ExecutionMeta, now: number, finishedAt: number): boolean {
    const execution = meta.execution;
    if (!execution.key || meta.state === "expired") {
      return false;
    }
    const keyDone = now - finishedAt > this.limits.keyRecordTtlMs;
    if (!execution.after) {
      return keyDone;
    }
    const issuedAt = execution.afterIssuedAt ?? execution.createdAt;
    const afterDone = now > issuedAt + this.limits.operationTtlMs + this.limits.afterGraceMs;
    return execution.headerKey ? keyDone && afterDone : afterDone;
  }

  private expireBodiesList(now: number) {
    let node = this.bodyHead;
    while (node !== null && node.bodyExpiryAt < now) {
      const next = node.bodyNext;
      this.unlinkBody(node);
      if (
        (node.flags & (FLAG_REMOVED | FLAG_FINAL)) === FLAG_FINAL &&
        !node.execution.bodyExpired
      ) {
        this.dropBodiesMeta(node);
      }
      node = next;
    }
  }

  private expireBodiesFullScan(now: number) {
    const bodyTtlMs = this.limits.bodyTtlMs;
    for (const execution of this.executions.values()) {
      const meta = (execution as ExecutionRecord)[GET_META]();
      if ((meta.flags & FLAG_FINAL) === 0) {
        continue;
      }
      const finishedAt = meta.finishedAt ?? execution.createdAt;
      if (!execution.bodyExpired && now - finishedAt > bodyTtlMs) {
        this.dropBodiesMeta(meta);
      }
    }
  }

  private expireKeyedList(now: number) {
    let node = this.keyedHead;
    while (node !== null && node.keyedExpiryAt < now) {
      const next = node.keyedNext;
      this.unlinkKeyed(node);
      if ((node.flags & (FLAG_REMOVED | FLAG_FINAL)) === FLAG_FINAL) {
        const finishedAt = node.finishedAt ?? node.execution.createdAt;
        if (this.isKeyedExpired(node, now, finishedAt)) {
          this.removeMeta(node);
        }
      }
      node = next;
    }
  }

  private expireKeyedFullScan(now: number) {
    for (const execution of this.executions.values()) {
      const meta = (execution as ExecutionRecord)[GET_META]();
      if ((meta.flags & FLAG_FINAL) === 0) {
        continue;
      }
      const finishedAt = meta.finishedAt ?? execution.createdAt;
      if (this.isKeyedExpired(meta, now, finishedAt)) {
        this.removeMeta(meta);
      }
    }
  }

  private evictExcessLoose() {
    const excess = this.looseCount - this.limits.maxLooseRecords;
    if (excess <= 0) {
      return;
    }
    if (this.looseSeqMonotonic) {
      let remaining = excess;
      while (remaining > 0 && this.looseHead !== null) {
        const meta = this.looseHead;
        this.removeMeta(meta);
        remaining--;
      }
      return;
    }
    let remaining = excess;
    for (const execution of this.executions.values()) {
      const meta = (execution as ExecutionRecord)[GET_META]();
      if ((meta.flags & FLAG_IN_LOOSE_LIST) !== 0) {
        this.removeMeta(meta);
        remaining--;
        if (remaining <= 0) {
          break;
        }
      }
    }
  }

  private evictExcessBodies() {
    if (this.bodyMonotonic && this.bodyHead !== null) {
      let node: ExecutionMeta | null = this.bodyHead;
      while (node !== null && this.totalBodyBytes > this.limits.maxBodyBytes) {
        const next: ExecutionMeta | null = node.bodyNext;
        if (
          (node.flags & (FLAG_REMOVED | FLAG_FINAL)) === FLAG_FINAL &&
          !node.execution.bodyExpired
        ) {
          this.dropBodiesMeta(node);
        } else {
          this.unlinkBody(node);
        }
        node = next;
      }
      if (this.totalBodyBytes <= this.limits.maxBodyBytes) {
        return;
      }
    }
    for (const execution of this.executions.values()) {
      if (this.totalBodyBytes <= this.limits.maxBodyBytes) {
        break;
      }
      const meta = (execution as ExecutionRecord)[GET_META]();
      if ((meta.flags & FLAG_FINAL) !== 0 && !execution.bodyExpired) {
        this.dropBodiesMeta(meta);
      }
    }
  }

  private bound(operation: Operation): boolean {
    const owner = operation.executionId ? this.executions.get(operation.executionId) : undefined;
    return owner !== undefined && !isFinal(owner.state);
  }

  private removeStale() {
    if (this.newlyFinalHead !== null) {
      this.settleNewlyFinal(this.now(), false);
    }
    if (this.looseCount === 0 && this.nonHeaderAfterCount === 0) {
      return;
    }
    for (const execution of this.executions.values()) {
      const meta = (execution as ExecutionRecord)[GET_META]();
      if (
        (meta.flags & FLAG_FINAL) !== 0 &&
        (!execution.key ||
          meta.state === "expired" ||
          (execution.after !== undefined && !execution.headerKey && !this.valid(execution.after)))
      ) {
        this.removeMeta(meta);
      }
    }
  }

  private removePastKeys(now: number) {
    const ttl = this.limits.keyRecordTtlMs;
    if (this.keyedMonotonic && this.keyedHasAfterCount === 0) {
      let node = this.keyedHead;
      while (node !== null) {
        const next = node.keyedNext;
        const finishedAt = node.finishedAt ?? node.execution.createdAt;
        if (now - finishedAt > ttl) {
          if (node.execution.headerKey) {
            this.removeMeta(node);
          }
          node = next;
          continue;
        }
        break;
      }
      return;
    }
    for (const execution of this.executions.values()) {
      const meta = (execution as ExecutionRecord)[GET_META]();
      if (
        (meta.flags & FLAG_FINAL) !== 0 &&
        execution.headerKey &&
        now - (meta.finishedAt ?? execution.createdAt) > ttl
      ) {
        this.removeMeta(meta);
      }
    }
  }

  private measure(execution: Execution): number {
    let size = 0;
    const results = execution.results;
    for (let i = 0; i < results.length; i++) {
      size += measureHolder(results[i]);
    }
    if (execution.observe !== undefined) {
      size += measureHolder(execution.observe);
    }
    return size;
  }

  private removeMeta(meta: ExecutionMeta) {
    const flags = meta.flags;
    if ((flags & FLAG_REMOVED) !== 0) {
      return;
    }
    meta.flags =
      (flags | FLAG_REMOVED) & ~(FLAG_BODY_TRACKED | FLAG_BODY_COUNTED | FLAG_NON_HEADER_AFTER);
    if ((flags & FLAG_BODY_TRACKED) !== 0) {
      this.totalBodyBytes -= meta.execution.bodySize ?? 0;
    }
    if ((flags & FLAG_BODY_COUNTED) !== 0) {
      this.unexpiredBodyCount--;
    }
    this.unlinkBody(meta);
    this.unlinkKeyed(meta);
    this.unlinkLoose(meta);
    if ((flags & FLAG_NON_HEADER_AFTER) !== 0) {
      this.nonHeaderAfterCount--;
    }
    this.forget(meta.execution);
    this.executions.delete(meta.execution.id);
  }

  private dropBodiesMeta(meta: ExecutionMeta) {
    const execution = meta.execution;
    if ((meta.flags & FLAG_BODY_TRACKED) !== 0) {
      this.totalBodyBytes -= execution.bodySize ?? 0;
      meta.flags &= ~FLAG_BODY_TRACKED;
    }
    if ((meta.flags & FLAG_BODY_COUNTED) !== 0) {
      meta.flags &= ~FLAG_BODY_COUNTED;
      this.unexpiredBodyCount--;
    }
    this.unlinkBody(meta);
    const results = execution.results;
    for (let i = 0; i < results.length; i++) {
      const result = results[i] as Record<string, unknown>;
      if ("snapshot" in result) delete result.snapshot;
      if ("data" in result) delete result.data;
      if ("diff" in result) delete result.diff;
      if ("value" in result) delete result.value;
    }
    if (execution.observe) {
      const observe = execution.observe;
      if ("snapshot" in observe) delete observe.snapshot;
      if ("data" in observe) delete observe.data;
      if ("diff" in observe) delete observe.diff;
      if ("value" in observe) delete observe.value;
    }
    execution.bodyExpired = true;
  }
}
