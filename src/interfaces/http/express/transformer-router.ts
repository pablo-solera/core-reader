import { Router, type Request, type RequestHandler, type Response } from "express";
import { createRequestSchema, requestStatusSchema, type CreateRequest } from "../../../contract/v1.js";
import {
  transformerContractVersion, transformerInfoSchema, transformerResources,
  type TransformerCapabilities, type TransformerCapability, type TransformerInfo, type TransformerPage, type TransformerResource, type TransformerState,
} from "../../../contract/transformer.js";
import { NotFoundError, NotSupportedError, ValidationError } from "../../../domain/errors.js";
import { checkServerOutput } from "./server-output.js";

export type TransformerListQuery = { status?: string[]; manufacturer?: string; axCode?: string; edition?: string; limit: number; cursor?: string };
export type TransformerCreateResult = { requestId: string; reused?: boolean };

export type TransformerResourceHandlers = {
  /** Middleware that runs before parsing, for example a multipart parser. */
  createMiddleware?: RequestHandler[];
  /** Replaces the JSON body parsing when the request is not plain JSON; it must return the contract's create shape. */
  parseCreate?(req: Request): CreateRequest | Promise<CreateRequest>;
  create?(input: CreateRequest, req: Request): Promise<TransformerCreateResult>;
  list?(query: TransformerListQuery): Promise<TransformerPage>;
  get?(requestId: string): Promise<TransformerState | null>;
  /** Resolves the signed URL of the primary artifact, or of the named one. */
  download?(requestId: string, artifact?: string): Promise<string>;
  cancel?(requestId: string): Promise<{ status: "cancelled" | "cancelling"; body: unknown }>;
};

export type TransformerRouterOptions = {
  service: string;
  version: string;
  manufacturers: string[] | (() => Promise<string[]>);
  handlers: Partial<Record<TransformerResource, TransformerResourceHandlers>>;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const withAsync = (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => { void handler(req, res).catch(next); };
const asString = (value: unknown) => typeof value === "string" ? value : undefined;
const paramString = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] ?? "" : value ?? "";
const requireRequestId = (value: string) => { if (!uuid.test(value)) throw new ValidationError("requestId must be a UUID"); return value; };

export function deriveTransformerCapabilities(handlers: TransformerRouterOptions["handlers"]): TransformerCapabilities {
  const capability = (resource?: TransformerResourceHandlers): TransformerCapability => ({ create: Boolean(resource?.create), list: Boolean(resource?.list), cancel: Boolean(resource?.cancel), download: Boolean(resource?.download) });
  return { loads: capability(handlers.loads), reports: capability(handlers.reports) };
}

/** `/v1/info` and the `loads` / `reports` resources of a transformer; unsupported operations answer 501 NOT_SUPPORTED. */
export function createTransformerRouter(options: TransformerRouterOptions): Router {
  const router = Router();
  const capabilities = deriveTransformerCapabilities(options.handlers);
  router.get("/info", withAsync(async (_req, res) => {
    const manufacturers = typeof options.manufacturers === "function" ? await options.manufacturers().catch(() => []) : options.manufacturers;
    return res.json(checkServerOutput(transformerInfoSchema, { service: options.service, version: options.version, contractVersion: transformerContractVersion, manufacturers, capabilities } satisfies TransformerInfo));
  }));

  for (const resource of transformerResources) {
    const handlers = options.handlers[resource];
    const base = `/${resource}`;
    const unsupported = (action: string): never => { throw new NotSupportedError(`${resource} ${action} is not supported by this transformer`, { resource, action }); };

    router.post(base, ...(handlers?.createMiddleware ?? []), withAsync(async (req, res) => {
      if (!handlers?.create) return unsupported("create");
      const input = handlers.parseCreate ? await handlers.parseCreate(req) : createRequestSchema.parse(req.body);
      const result = await handlers.create(input, req);
      return res.status(result.reused ? 200 : 202).json({ requestId: result.requestId, resource, status: "queued", ...(result.reused === undefined ? {} : { reused: result.reused }), links: { self: `/v1/${resource}/${result.requestId}` } });
    }));
    router.get(base, withAsync(async (req, res) => {
      if (!handlers?.list) return unsupported("list");
      const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ValidationError("limit must be an integer between 1 and 100");
      const status = typeof req.query.status === "string" ? req.query.status.split(",").map(item => item.trim()).filter(Boolean) : undefined;
      const invalid = status?.find(item => !requestStatusSchema.safeParse(item).success);
      if (invalid) throw new ValidationError(`Invalid status filter: ${invalid}`);
      return res.json(await handlers.list({ status, manufacturer: asString(req.query.manufacturer), axCode: asString(req.query.axCode), edition: asString(req.query.edition), limit, cursor: asString(req.query.cursor) }));
    }));
    router.get(`${base}/:requestId`, withAsync(async (req, res) => {
      const requestId = requireRequestId(paramString(req.params.requestId));
      if (!handlers?.get) return unsupported("status");
      const state = await handlers.get(requestId);
      if (!state) throw new NotFoundError(`${resource} request not found`, { requestId });
      return res.json(state);
    }));
    router.get(`${base}/:requestId/download`, withAsync(async (req, res) => {
      const requestId = requireRequestId(paramString(req.params.requestId));
      if (!handlers?.download) return unsupported("download");
      return res.redirect(307, await handlers.download(requestId, asString(req.query.artifact)));
    }));
    router.post(`${base}/:requestId/cancel`, withAsync(async (req, res) => {
      const requestId = requireRequestId(paramString(req.params.requestId));
      if (!handlers?.cancel) return unsupported("cancel");
      const result = await handlers.cancel(requestId);
      return res.status(result.status === "cancelling" ? 202 : 200).json(result.body);
    }));
  }
  router.use((_req, _res, next) => next(new NotFoundError("Route not found")));
  return router;
}
