import { OpenAPIRegistry, OpenApiGeneratorV3 } from "@asteasolutions/zod-to-openapi";
import { artifactSchema, createRequestSchema, errorBodySchema } from "./v1.js";
import { systemPaths, toJsonSchema, type OpenApiPathItem } from "./openapi.js";
import { transformerCapabilitiesSchema, transformerEnqueuedSchema, transformerInfoSchema, transformerPageSchema, transformerStateSchema, transformerSummarySchema } from "./transformer.js";

const requestId = { name: "requestId", in: "path", required: true, schema: { type: "string", format: "uuid" } };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (name: string) => ({ "application/json": { schema: ref(name) } });

function resourcePaths(resource: "loads" | "reports", noun: string): Record<string, OpenApiPathItem> {
  const tag = resource === "loads" ? "Loads" : "Reports";
  return {
    [`/v1/${resource}`]: {
      get: { tags: [tag], summary: `List ${noun} requests`, description: `Returns a cursor-paginated page of ${noun} requests.`, parameters: ["status", "manufacturer", "axCode", "edition", "limit", "cursor"].map(name => ({ name, in: "query", schema: name === "limit" ? { type: "integer", minimum: 1, maximum: 100, default: 50 } : { type: "string" } })), responses: { "200": { description: "A page of requests.", content: json("TransformerPage") }, "400": { description: "Invalid filters." }, "501": { description: "Listing is not supported." } } },
      post: { tags: [tag], summary: `Create a ${noun} request`, description: `Queues a ${noun} job over data that a reader already stored in S3. The criteria that identify the extractions live in \`selection\`.`, requestBody: { required: true, content: json("CreateRequest") }, responses: { "202": { description: "The request was queued.", content: json("TransformerEnqueued") }, "200": { description: "An identical active request was reused.", content: json("TransformerEnqueued") }, "400": { description: "Invalid request." }, "422": { description: "A required extraction does not exist (NOT_AVAILABLE)." }, "501": { description: "Not supported by this transformer." } } },
    },
    [`/v1/${resource}/{requestId}`]: { get: { tags: [tag], summary: `Get a ${noun} request`, description: "Returns the state, progress and, once finished, the summary and artifacts.", parameters: [requestId], responses: { "200": { description: "Request state.", content: json("TransformerState") }, "400": { description: "Invalid request ID." }, "404": { description: "Request not found." } } } },
    [`/v1/${resource}/{requestId}/download`]: { get: { tags: [tag], summary: `Download the ${noun} artifact`, description: "Redirects to a signed URL. A request that failed after its file was stored still serves it.", parameters: [requestId, { name: "artifact", in: "query", schema: { type: "string" } }], responses: { "307": { description: "Redirect to a signed download URL." }, "404": { description: "Request not found." }, "409": { description: "No file is available (NOT_READY or CONFLICT)." }, "501": { description: "Not supported by this transformer." } } } },
    [`/v1/${resource}/{requestId}/cancel`]: { post: { tags: [tag], summary: `Cancel a ${noun} request`, parameters: [requestId], responses: { "200": { description: "Request cancelled." }, "202": { description: "Cancellation is in progress." }, "404": { description: "Request not found." }, "409": { description: "Request cannot be cancelled." }, "501": { description: "Not supported by this transformer." } } } },
  };
}

export function generateTransformerOpenApi(options: { title: string; version: string; serverUrl: string; selectionSchemas?: Record<string, unknown>; paths?: Record<string, OpenApiPathItem> }) {
  const registry = new OpenAPIRegistry();
  registry.register("Artifact", artifactSchema);
  registry.register("CreateRequest", createRequestSchema);
  registry.register("ErrorBody", errorBodySchema);
  registry.register("TransformerCapabilities", transformerCapabilitiesSchema);
  registry.register("TransformerEnqueued", transformerEnqueuedSchema);
  registry.register("TransformerInfo", transformerInfoSchema);
  registry.register("TransformerPage", transformerPageSchema);
  registry.register("TransformerState", transformerStateSchema);
  registry.register("TransformerSummary", transformerSummarySchema);
  for (const [name, schema] of Object.entries(options.selectionSchemas ?? {})) registry.registerComponent("schemas", name, toJsonSchema(schema) as never);
  const generated = new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: "3.0.3",
    info: { title: options.title, version: options.version, description: "Versioned API contract shared by manufacturer transformers." },
    servers: [{ url: options.serverUrl, description: "Transformer API base URL" }],
    tags: [
      { name: "System", description: "Process liveness, dependency readiness, and API documentation." },
      { name: "Info", description: "Service identity, supported manufacturers, and resource capabilities." },
      { name: "Loads", description: "Bring extracted data into the target data model." },
      { name: "Reports", description: "Produce the deliverable from extracted data." },
    ],
  });
  const paths = {
    ...systemPaths,
    "/v1/info": { get: { tags: ["Info"], summary: "Get transformer identity and capabilities", description: "Returns the service identity, version, manufacturers and supported resources.", responses: { "200": { description: "Transformer information.", content: json("TransformerInfo") } } } },
    ...resourcePaths("loads", "load"),
    ...resourcePaths("reports", "report"),
    ...(options.paths ?? {}),
  } as Record<string, Record<string, Record<string, unknown>>>;
  for (const [path, item] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      operation.tags ??= [path.startsWith("/v1/loads") ? "Loads" : path.startsWith("/v1/reports") ? "Reports" : path.startsWith("/v1/") ? "Info" : "System"];
      operation.summary ??= `${method.toUpperCase()} ${path}`;
      operation.description ??= `Executes the ${method.toUpperCase()} operation for ${path}.`;
    }
  }
  return { ...generated, paths };
}
