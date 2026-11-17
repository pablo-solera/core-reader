import { z } from "zod";
import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import { applicationErrorCodes } from "../domain/errors.js";
import { requestStatuses } from "../domain/request-status.js";
import { artifactSchema, createRequestSchema } from "./v1.js";

extendZodWithOpenApi(z);

export const transformerContractVersion = "1.0.0" as const;

/** `loads` bring extracted data into the target data model; `reports` produce the deliverable (for example a workbook). */
export const transformerResourceSchema = z.enum(["loads", "reports"]);
export type TransformerResource = z.infer<typeof transformerResourceSchema>;
export const transformerResources = transformerResourceSchema.options;

export const transformerStateSchema = z.object({
  requestId: z.string().uuid(),
  resource: transformerResourceSchema,
  service: z.string().min(1),
  status: z.enum(requestStatuses),
  /** Manufacturer-specific phase, for example `reading`, `pivoting` or `marking`. */
  stage: z.string(),
  progress: z.number().int().min(0).max(100).nullable(),
  /** The create request, as received. Manufacturer-specific criteria live in `selection`. */
  request: createRequestSchema,
  artifacts: z.array(artifactSchema),
  error: z.object({ code: z.enum(applicationErrorCodes), message: z.string() }).nullable(),
  /** Free-form summary: row counts, warnings, what happened to side effects. */
  details: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable(),
});
export type TransformerState = z.infer<typeof transformerStateSchema>;

export const transformerEnqueuedSchema = z.object({
  requestId: z.string().uuid(),
  resource: transformerResourceSchema,
  status: z.literal("queued"),
  /** True when an identical active request already existed and was reused instead of queueing a new one. */
  reused: z.boolean().optional(),
  links: z.object({ self: z.string() }),
});
export type TransformerEnqueued = z.infer<typeof transformerEnqueuedSchema>;

export const transformerSummarySchema = transformerStateSchema.omit({ details: true, artifacts: true }).extend({ artifactCount: z.number().int().nonnegative() });
export type TransformerSummary = z.infer<typeof transformerSummarySchema>;
export const transformerPageSchema = z.object({ items: z.array(transformerSummarySchema), nextCursor: z.string().nullable() });
export type TransformerPage = z.infer<typeof transformerPageSchema>;

const capabilitySchema = z.object({ create: z.boolean(), list: z.boolean(), cancel: z.boolean(), download: z.boolean() });
export type TransformerCapability = z.infer<typeof capabilitySchema>;
export const transformerCapabilitiesSchema = z.object({ loads: capabilitySchema, reports: capabilitySchema });
export type TransformerCapabilities = z.infer<typeof transformerCapabilitiesSchema>;

export const transformerInfoSchema = z.object({
  service: z.string().min(1),
  version: z.string().min(1),
  contractVersion: z.literal(transformerContractVersion),
  manufacturers: z.array(z.string()),
  capabilities: transformerCapabilitiesSchema,
});
export type TransformerInfo = z.infer<typeof transformerInfoSchema>;

/** Normative route inventory; the router mounts all of them and answers 501 for what a service does not support. */
export const transformerPaths = [
  "get /v1/info",
  ...transformerResources.flatMap(resource => [
    `get /v1/${resource}`, `post /v1/${resource}`, `get /v1/${resource}/{requestId}`, `get /v1/${resource}/{requestId}/download`, `post /v1/${resource}/{requestId}/cancel`,
  ]),
] as const;
