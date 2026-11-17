import type { ApplicationErrorCode } from "../domain/errors.js";
import type { CreateRequest } from "../contract/v1.js";
import { toRequestStatus } from "../contract/v1.js";
import type { TransformerResource, TransformerState, TransformerSummary } from "../contract/transformer.js";

export type TransformerStateInput = {
  requestId: string;
  resource: TransformerResource;
  service: string;
  /** The service's own status; `toRequestStatus` maps phases such as `pivoting` to `running`. */
  status: string;
  stage: string;
  progress: number | null;
  request: CreateRequest;
  artifacts?: TransformerState["artifacts"];
  /** A message, or a message with the code of the failure that caused it. */
  error?: string | { code?: ApplicationErrorCode; message: string } | null;
  details?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
};

/** Builds the contract state from a service's own record. The error code is kept, defaulting to INTERNAL_ERROR. */
export function toTransformerState(input: TransformerStateInput): TransformerState {
  const error = typeof input.error === "string" ? { code: "INTERNAL_ERROR" as const, message: input.error }
    : input.error ? { code: input.error.code ?? "INTERNAL_ERROR", message: input.error.message } : null;
  return {
    requestId: input.requestId, resource: input.resource, service: input.service, status: toRequestStatus(input.status), stage: input.stage, progress: input.progress,
    request: input.request, artifacts: input.artifacts ?? [], error, ...(input.details ? { details: input.details } : {}),
    createdAt: input.createdAt, updatedAt: input.updatedAt, completedAt: input.completedAt ?? null,
  };
}

export function toTransformerSummary(state: TransformerState): TransformerSummary {
  const { details: _details, artifacts, ...rest } = state;
  return { ...rest, artifactCount: artifacts.length };
}
