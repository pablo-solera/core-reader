import type { Logger } from "../application/ports/runtime.js";

type Sink = Pick<Console, "info" | "warn" | "error">;

/** One JSON object per line: `{ event, ...data }`. Callers must never pass secrets or raw payloads. */
export function createJsonLogger(sink: Sink = console): Logger {
  // Never let logging throw: circular data and BigInt would, and an Error would serialise as {}.
  const replacer = (_key: string, value: unknown) => {
    if (typeof value === "bigint") return value.toString();
    if (value instanceof Error) return { name: value.name, message: value.message };
    return value;
  };
  const seen = () => { const parents = new WeakSet<object>(); return (key: string, value: unknown) => {
    const next = replacer(key, value);
    if (next && typeof next === "object") { if (parents.has(next)) return "[Circular]"; parents.add(next); }
    return next;
  }; };
  const line = (event: string, data: Record<string, unknown>) => {
    try { return JSON.stringify({ event, ...data }, seen()); }
    catch { return JSON.stringify({ event, logError: "unserialisable log data" }); }
  };
  return {
    info: (event, data = {}) => sink.info(line(event, data)),
    warn: (event, data = {}) => sink.warn(line(event, data)),
    error: (event, data = {}) => sink.error(line(event, data)),
  };
}
