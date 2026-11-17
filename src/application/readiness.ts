import type { ReadinessCheck } from "./ports/runtime.js";

export type ReadinessResult = { ready: boolean; checks: Record<string, "ok" | "error"> };

export const defaultReadinessTimeoutMs = 2000;

/** A check that does not answer within `timeoutMs` counts as failed, so a hung dependency cannot hang /ready. */
export async function checkReadiness(checks: Record<string, ReadinessCheck>, timeoutMs = defaultReadinessTimeoutMs): Promise<ReadinessResult> {
  const results = await Promise.all(Object.entries(checks).map(async ([name, check]) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([check(), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs); })]);
      return [name, "ok"] as const;
    }
    catch { return [name, "error"] as const; }
    finally { if (timer) clearTimeout(timer); }
  }));
  const values = Object.fromEntries(results);
  return { ready: Object.values(values).every(result => result === "ok"), checks: values };
}
