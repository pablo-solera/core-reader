import { z } from "zod";
import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";

extendZodWithOpenApi(z);

/** Version written by the readers from now on. Version 1 manifests (one shape per manufacturer) are still readable. */
export const manifestSchemaVersion = 2 as const;

export const manifestFileSchema = z.object({
  name: z.string().min(1),
  /** What the file is, for example `catalog`, `navigation`, `operations`, `timeDocument`. */
  role: z.string().min(1),
  /** The sub-unit it belongs to when a unit has several (a catalogue id, an operation id). */
  unit: z.string().optional(),
});

export const extractionManifestSchema = z.object({
  schemaVersion: z.literal(manifestSchemaVersion),
  manufacturer: z.string().min(1),
  /** `labour` or `parts`. */
  resource: z.string().min(1),
  /** The thing that was extracted and is complete as a whole: a model designation, a typekey. */
  unit: z.string().min(1),
  /** Folder of the unit, relative to the S3 prefix. */
  path: z.string().min(1),
  date: z.string().regex(/^\d{8}$/),
  requestId: z.string().min(1),
  axCode: z.string().optional(),
  edition: z.string().optional(),
  language: z.string().optional(),
  dataVersion: z.string().nullable().optional(),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime(),
  durationMs: z.number().int().nonnegative(),
  /** Every file of the unit, as stored. A manifest is written last, so listing it means the unit is complete. */
  files: z.array(manifestFileSchema),
  counts: z.record(z.string(), z.number()).optional(),
  /** Manufacturer-specific content that transformers of that manufacturer understand. */
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ExtractionManifest = z.infer<typeof extractionManifestSchema>;
export type ManifestFile = z.infer<typeof manifestFileSchema>;

const legacyManifestSchema = z.object({ schemaVersion: z.literal(1) }).passthrough();

export type ParsedManifest =
  | { ok: true; version: 2; manifest: ExtractionManifest }
  | { ok: true; version: 1; manifest: Record<string, unknown> & { schemaVersion: 1 } }
  | { ok: false; reason: string };

export const manifestFileName = (unit: string) => `${unit}_completed.json`;

/** Accepts a version 2 manifest, or a version 1 one (kept as an opaque object for the manufacturer's own transformer). */
export function parseExtractionManifest(raw: unknown): ParsedManifest {
  const current = extractionManifestSchema.safeParse(raw);
  if (current.success) return { ok: true, version: 2, manifest: current.data };
  const legacy = legacyManifestSchema.safeParse(raw);
  if (legacy.success) return { ok: true, version: 1, manifest: legacy.data as Record<string, unknown> & { schemaVersion: 1 } };
  const schemaVersion = typeof raw === "object" && raw !== null ? (raw as { schemaVersion?: unknown }).schemaVersion : undefined;
  return { ok: false, reason: schemaVersion === 2 ? `invalid manifest: ${current.error.issues.map(issue => `${issue.path.join(".")} ${issue.message}`).slice(0, 3).join("; ")}` : `unsupported schemaVersion ${String(schemaVersion)}` };
}

/** Validates and returns the manifest a reader is about to write. */
export function buildExtractionManifest(input: z.input<typeof extractionManifestSchema>): ExtractionManifest {
  return extractionManifestSchema.parse(input);
}

/** Path-safe segment used in every S3 folder name. */
export function pathSegment(value: string): string {
  const segment = value.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  if (!segment) throw new Error(`Value "${value}" cannot be used as a path segment`);
  return segment;
}

export type ExtractionFolderInput = {
  /** Top-level folder per manufacturer group, for example `BMW` or `MERCEDES`. */
  group: string;
  manufacturer: string;
  resource: string;
  /** Manufacturer-specific levels between the resource and the date (series, family). */
  segments: string[];
  date: string;
  unit: string;
};

/** `{group}/{manufacturer}/{resource}/{...segments}/{YYYYMMDD}/{unit}`, relative to the S3 prefix. */
export function extractionFolder(input: ExtractionFolderInput): string {
  if (!/^\d{8}$/.test(input.date)) throw new Error(`date must use the YYYYMMDD format, got "${input.date}"`);
  return [input.group, pathSegment(input.manufacturer), input.resource, ...input.segments.map(pathSegment), input.date, pathSegment(input.unit)].join("/");
}

type JsonReader = { getJsonIfExists<T>(key: string): Promise<T | undefined>; objectKey(...parts: string[]): string };

/** Reads and parses the manifest of one unit; undefined when it was never completed. */
export async function readExtractionManifest(storage: JsonReader, folder: string, unit: string): Promise<ParsedManifest | undefined> {
  const raw = await storage.getJsonIfExists<unknown>(storage.objectKey(folder, manifestFileName(unit)));
  return raw === undefined ? undefined : parseExtractionManifest(raw);
}
