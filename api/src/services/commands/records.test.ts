import { describe, expect, test } from "vitest";
import { DEFAULT_RECORD_LIMITS, Records, type ExecutionState } from "./records.js";

describe("Records", () => {
  test("keeps the epoch check of an after whose token was dropped while it waited", () => {
    let now = 0;
    const records = new Records(DEFAULT_RECORD_LIMITS, () => now);
    const after = records.issue();
    const execution = records.create({
      key: null,
      hash: "h",
      mutating: true,
      after,
    });
    now = 2 * 60 * 60_000;
    records.sweep();
    expect(records.valid(after)).toBe(false);
    expect(records.epochChangedSince(execution)).toBe(false);
  });

  test("expires bodies after bodyTtlMs and enforces maxBodyBytes in creation order", () => {
    let now = 1_000;
    const records = new Records(
      {
        ...DEFAULT_RECORD_LIMITS,
        bodyTtlMs: 1_000,
        maxBodyBytes: 100,
      },
      () => now,
    );

    const first = records.create({ key: "k1", headerKey: true, hash: "h1", mutating: false });
    first.state = "completed";
    first.finishedAt = now;
    first.results.push({ ok: true, effect: "none", snapshot: "a".repeat(60) });

    now += 100;
    const second = records.create({ key: "k2", headerKey: true, hash: "h2", mutating: false });
    second.state = "completed";
    second.finishedAt = now;
    second.results.push({ ok: true, effect: "none", snapshot: "b".repeat(40) });

    now += 100;
    const third = records.create({ key: "k3", headerKey: true, hash: "h3", mutating: false });
    third.state = "completed";
    third.finishedAt = now;
    third.results.push({ ok: true, effect: "none", snapshot: "c".repeat(40) });

    records.sweep();
    expect(first.bodyExpired).toBe(true);
    expect("snapshot" in first.results[0]).toBe(false);
    expect(second.bodyExpired).toBe(false);
    expect(third.bodyExpired).toBe(false);

    // Advance past bodyTtlMs for second, but not third
    now = second.finishedAt + 1_001;
    records.sweep();
    expect(second.bodyExpired).toBe(true);
    expect(third.bodyExpired).toBe(false);
    expect(records.get("x-3")).toBeDefined();
  });

  test("enforces maxLooseRecords by evicting the oldest loose executions", () => {
    let now = 1_000;
    const records = new Records(
      {
        ...DEFAULT_RECORD_LIMITS,
        maxLooseRecords: 2,
      },
      () => now,
    );

    const loose1 = records.create({ key: null, hash: "h1", mutating: false });
    loose1.state = "completed";
    loose1.finishedAt = ++now;

    const loose2 = records.create({ key: null, hash: "h2", mutating: false });
    loose2.state = "completed";
    loose2.finishedAt = ++now;

    const loose3 = records.create({ key: "k3", headerKey: false, hash: "h3", mutating: false });
    loose3.state = "expired";
    loose3.finishedAt = ++now;

    records.sweep();
    expect(records.get(loose1.id)).toBeUndefined();
    expect(records.get(loose2.id)).toBeDefined();
    expect(records.get(loose3.id)).toBeDefined();
  });

  test("keeps bound operations alive past watermark until their execution finishes", () => {
    let now = 1_000;
    const records = new Records(
      {
        ...DEFAULT_RECORD_LIMITS,
        operationTtlMs: 1_000,
        protectedMs: 500,
        maxOperations: 2,
      },
      () => now,
    );

    const running = records.create({ key: "k1", headerKey: true, hash: "h1", mutating: true });
    const boundOp = records.issue(running);
    now += 2_000;
    records.issue();
    records.issue();
    records.sweep();

    expect(records.valid(boundOp)).toBe(true);

    running.state = "completed";
    running.finishedAt = now;
    records.sweep();
    expect(records.valid(boundOp)).toBe(false);
  });

  test("does not drop bodies during relieve() before sweep() runs", () => {
    let now = 1_000;
    const records = new Records(
      {
        ...DEFAULT_RECORD_LIMITS,
        bodyTtlMs: 500,
        keyRecordTtlMs: 1_000,
        maxRecords: 2,
      },
      () => now,
    );

    const oldHeader = records.create({ key: "k1", headerKey: true, hash: "h1", mutating: false });
    oldHeader.state = "completed";
    oldHeader.finishedAt = now;
    oldHeader.results.push({ ok: true, effect: "none", snapshot: "keep-until-sweep" });

    const nonHeader = records.create({ key: "k2", headerKey: false, hash: "h2", mutating: false });
    nonHeader.state = "completed";
    nonHeader.finishedAt = now;
    nonHeader.results.push({ ok: true, effect: "none", snapshot: "also-keep" });

    const third = records.create({ key: "k3", headerKey: true, hash: "h3", mutating: false });
    third.state = "running";

    now += 2_000;
    records.relieve();

    expect(records.get(oldHeader.id)).toBeUndefined();
    expect(records.get(nonHeader.id)).toBeDefined();
    expect(nonHeader.bodyExpired).toBe(false);

    records.sweep();
    expect(nonHeader.bodyExpired).toBe(true);
    expect(records.get(nonHeader.id)).toBeUndefined();
  });

  test("handles repeated steady-state sweeps, link() upgrades, and CSPRNG token format", () => {
    let now = 10_000;
    const records = new Records(DEFAULT_RECORD_LIMITS, () => now);
    const seenTokens = new Set<string>();
    const execution = records.create({
      key: "k-main",
      headerKey: false,
      hash: "h",
      mutating: false,
    });

    for (let i = 0; i < 250; i++) {
      now += 1;
      const token = records.issue(execution);
      expect(token).toMatch(/^op_[a-z0-9]{10}$/);
      seenTokens.add(token);
    }
    expect(seenTokens.size).toBe(250);

    for (const state of [
      "completed",
      "failed",
      "cancelled",
      "timeout",
      "expired",
    ] as ExecutionState[]) {
      const ex = records.create({
        key: `k-${state}`,
        headerKey: false,
        hash: state,
        mutating: false,
      });
      ex.state = state;
      ex.finishedAt = now;
      expect(ex.state).toBe(state);
      expect(JSON.parse(JSON.stringify(ex)).state).toBe(state);
    }

    const upgraded = records.create({
      key: "after-k",
      headerKey: false,
      hash: "u",
      mutating: false,
      after: [...seenTokens][0],
    });
    upgraded.state = "completed";
    upgraded.finishedAt = now;
    records.link("header-alias", upgraded);
    expect(records.byKey("header-alias")).toBe(upgraded);

    // Steady-state sweeps with no state changes remain consistent
    for (let i = 0; i < 100; i++) {
      now += 1;
      records.sweep();
    }
    expect(records.get(execution.id)).toBe(execution);
    expect(records.get(upgraded.id)).toBe(upgraded);
  });
});
