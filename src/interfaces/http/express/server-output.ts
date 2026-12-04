import type { z } from "zod";
import { ApplicationError } from "../../../domain/errors.js";

/** Validates something the service itself built. A mismatch is a bug of the service, not a bad request, so it must not become a 400. */
export function checkServerOutput<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ApplicationError("INTERNAL_ERROR", "The service produced an invalid response", undefined, { cause: result.error });
}
