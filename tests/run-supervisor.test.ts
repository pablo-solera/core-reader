import { describe, expect, test } from "bun:test";
import { superviseRun } from "../src/infrastructure/redis/run-supervisor.js";

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("superviseRun", () => {
  test("beats once at start and on every tick until stopped", async () => {
    let beats = 0;
    const run = await superviseRun({ requestId: "a", runId: "r", heartbeat: { beat: async () => { beats++; return true; } }, intervalMs: 5 });
    await wait(40);
    run.stop();
    const after = beats;
    expect(after).toBeGreaterThan(2);
    await wait(30);
    expect(beats).toBe(after);
    expect(run.signal.aborted).toBe(false);
  });

  test("a failing first beat reaches the caller and leaves no timer behind", async () => {
    let beats = 0;
    await expect(superviseRun({ requestId: "a", runId: "r", heartbeat: { beat: async () => { beats++; throw new Error("redis down"); } }, intervalMs: 5 })).rejects.toThrow("redis down");
    await wait(30);
    expect(beats).toBe(1);
  });

  test("a failing tick is logged and tried again", async () => {
    let beats = 0;
    const warnings: string[] = [];
    const run = await superviseRun({ requestId: "a", runId: "r", intervalMs: 5, logger: { warn: event => { warnings.push(event); } }, heartbeat: { beat: async () => { if (++beats === 2) throw new Error("blip"); return true; } } });
    await wait(40);
    run.stop();
    expect(warnings).toEqual(["run_supervisor_tick_failed"]);
    expect(beats).toBeGreaterThan(3);
    expect(run.signal.aborted).toBe(false);
  });

  test("aborts when the cancellation flag is set", async () => {
    let requested = false;
    const run = await superviseRun({ requestId: "a", runId: "r", heartbeat: { beat: async () => true }, cancellation: { isRequested: async () => requested }, intervalMs: 5 });
    expect(run.signal.aborted).toBe(false);
    requested = true;
    await wait(30);
    expect(run.signal.aborted).toBe(true);
    expect(run.reason()).toBe("cancelled");
    run.stop();
  });

  test("aborts as soon as another run owns the heartbeat", async () => {
    let owned = true;
    const run = await superviseRun({ requestId: "a", runId: "old", heartbeat: { beat: async () => owned }, intervalMs: 5 });
    owned = false;
    await wait(30);
    expect(run.signal.aborted).toBe(true);
    expect(run.reason()).toBe("replaced");
  });

  test("a request already cancelled or replaced at start returns an aborted signal without a timer", async () => {
    const cancelled = await superviseRun({ requestId: "a", runId: "r", heartbeat: { beat: async () => true }, cancellation: { isRequested: async () => true } });
    expect(cancelled.signal.aborted).toBe(true);
    const replaced = await superviseRun({ requestId: "a", runId: "r", heartbeat: { beat: async () => false } });
    expect(replaced.reason()).toBe("replaced");
  });
});
