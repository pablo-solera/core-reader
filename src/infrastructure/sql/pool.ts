/** Minimal structural view of an `mssql` pool, so adapters and tests do not depend on the driver types. */
export interface SqlRequest {
  input(name: string, value: unknown): SqlRequest;
  query<T = Record<string, unknown>>(text: string): Promise<{ recordset: T[]; rowsAffected: number[] }>;
}
export interface SqlPool {
  request(): SqlRequest;
  close(): Promise<unknown>;
}

export type SqlSettings = {
  server: string;
  port?: number;
  instance?: string;
  database: string;
  user: string;
  password: string;
  encrypt?: boolean;
  trustServerCertificate?: boolean;
  tlsServerName?: string;
  connectionTimeoutMs?: number;
  requestTimeoutMs?: number;
  poolMax?: number;
};

export type SqlPoolManager = {
  get(): Promise<SqlPool>;
  close(): Promise<void>;
};

type Connect = (config: Record<string, unknown>) => Promise<SqlPool>;

const connectWithDriver: Connect = async config => {
  const { default: sql } = await import("mssql");
  return await new sql.ConnectionPool(config as never).connect() as unknown as SqlPool;
};

/**
 * Lazy, shared SQL Server pool. `mssql` is an optional peer dependency and is only imported on the first use.
 * Connection errors never include the configuration (server, user or password).
 */
export function createSqlPool(settings: SqlSettings, connect: Connect = connectWithDriver): SqlPoolManager {
  let pending: Promise<SqlPool> | undefined;
  const instance = settings.instance?.trim();
  const config = {
    server: settings.server.trim(),
    port: instance ? undefined : settings.port,
    user: settings.user.trim(),
    password: settings.password,
    database: settings.database,
    connectionTimeout: settings.connectionTimeoutMs ?? 15000,
    requestTimeout: settings.requestTimeoutMs ?? 30000,
    pool: { max: settings.poolMax ?? 4, min: 0, idleTimeoutMillis: 30000 },
    options: {
      encrypt: settings.encrypt ?? true,
      trustServerCertificate: settings.trustServerCertificate ?? false,
      ...(settings.tlsServerName?.trim() ? { serverName: settings.tlsServerName.trim() } : {}),
      ...(instance ? { instanceName: instance } : {}),
    },
  };
  return {
    get() {
      if (!settings.server.trim() || !settings.user.trim() || !settings.password) return Promise.reject(new Error("SQL server, user and password are required"));
      pending ??= connect(config).catch(error => {
        pending = undefined;
        const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
        throw new Error(`Unable to connect to the configured SQL Server${code ? ` (${code})` : ""}`, { cause: error });
      });
      return pending;
    },
    async close() {
      const current = pending;
      pending = undefined;
      if (!current) return;
      try { await (await current).close(); }
      catch { /* Shutdown must not log connection configuration or mask the original exit. */ }
    },
  };
}
