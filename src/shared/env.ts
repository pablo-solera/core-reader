import { readFileSync } from "node:fs";

/** Zod preprocessor: an empty string counts as not set, so a blank `.env.example` line does not override the default. */
export const emptyToUndefined = (value: unknown) => value === "" ? undefined : value;

/** A copy of the environment without the variables that are empty strings. Pass it to the config schema instead of `process.env`. */
export function withoutEmptyValues(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
}

/** The `version` of a package.json, so a service never hard-codes it. */
export function readPackageVersion(packageJsonPath: string | URL): string {
  const version = (JSON.parse(readFileSync(packageJsonPath, "utf8")) as { version?: unknown }).version;
  if (typeof version !== "string" || !version) throw new Error(`No version in ${String(packageJsonPath)}`);
  return version;
}
