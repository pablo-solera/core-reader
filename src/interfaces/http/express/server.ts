import type { Logger } from "../../../application/ports/runtime.js";

type Listenable = { listen(port: number, host: string, callback: () => void): ClosableServer };
type ClosableServer = { close(callback: (error?: Error) => void): unknown };

export type StartApiOptions = {
  app: Listenable;
  host: string;
  port: number;
  logger: Logger;
  /** Releases the service dependencies once the server stopped accepting connections. */
  close(): Promise<void>;
  /** Replaceable for tests; defaults to `process.once`. */
  registerSignals?(handler: (signal: string) => void): void;
};

/** Listens and closes gracefully on SIGINT/SIGTERM: stop accepting, then release dependencies. */
export function startApi(options: StartApiOptions) {
  const { logger } = options;
  const server = options.app.listen(options.port, options.host, () => logger.info("api_listening", { host: options.host, port: options.port }));
  let shuttingDown = false;
  async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("api_shutdown_started", { signal });
    await new Promise<void>(resolve => server.close(async error => {
      if (error) logger.error("api_server_close_failed", { signal, error: error.message });
      try { await options.close(); }
      catch (closeError) { logger.error("api_dependencies_close_failed", { error: closeError instanceof Error ? closeError.message : String(closeError) }); }
      process.exitCode = error ? 1 : 0;
      resolve();
    }));
  }
  (options.registerSignals ?? (handler => {
    process.once("SIGINT", () => { handler("SIGINT"); });
    process.once("SIGTERM", () => { handler("SIGTERM"); });
  }))(signal => { void shutdown(signal); });
  return { server, shutdown };
}
