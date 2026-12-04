import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createHash } from "node:crypto";
import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  type ServiceInputTypes,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { HttpRequest } from "@smithy/core/protocols";
import { FetchHttpHandler } from "@smithy/fetch-http-handler";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Logger } from "../../application/ports/runtime.js";
import { ApplicationError } from "../../domain/errors.js";
import { ObjectNotFoundError } from "../../domain/artifact-errors.js";
import { S3Store } from "./object-storage.js";

export type AwsStorageSettings = {
  bucket: string;
  region?: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** Prefix prepended to every key built with `objectKey`. */
  prefix?: string;
  autoCreateBucket?: boolean;
  /** Timeout of every S3 attempt and of every pause while an object body is being read (default 30 s). */
  requestTimeoutMs?: number;
  signedUrlExpiresInSeconds?: number;
  /** Maximum number of objects `listObjects` may return before failing. */
  maxListedObjects?: number;
  /** Guards `deletePrefix`: a prefix is only deleted when this returns true. */
  isDeletablePrefix?: (prefix: string) => boolean;
  logger?: Pick<Logger, "info">;
};

const trimSlashes = (value: string) => value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

/**
 * The request timeout stops applying once the headers arrive; this fails a body that then stalls instead of hanging the reader forever.
 * The timer runs only while the consumer is waiting for data (a slow consumer that stops reading is not a stalled download),
 * and the source is not read until the consumer asks, so no chunk is lost between this wrapper and a later `pipe`.
 */
function failWhenIdle(source: Readable, idleMs: number, key: string): Readable {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const out = new Readable({
    read() {
      clearTimeout(timer);
      timer = setTimeout(() => out.destroy(new Error(`S3 object ${key} stalled: no data for ${idleMs}ms`)), idleMs);
      source.resume();
    },
    destroy(error, callback) {
      clearTimeout(timer);
      source.destroy();
      callback(error);
    },
  });
  source.on("data", chunk => {
    clearTimeout(timer);
    if (!out.push(chunk)) source.pause();
  });
  source.on("end", () => { clearTimeout(timer); out.push(null); });
  source.on("error", error => out.destroy(error));
  source.pause();
  return out;
}

export function createAwsObjectStorage(settings: AwsStorageSettings, requestHandler?: S3ClientConfig["requestHandler"]) {
  const requestTimeoutMs = settings.requestTimeoutMs ?? 30_000;
  // The SDK retries a failed attempt, so the whole operation may take several attempts, each limited by requestTimeoutMs.
  const operationTimeoutMs = requestTimeoutMs * 3;
  const maxListed = settings.maxListedObjects ?? 10_000;
  const client = new S3Client({
    region: settings.region ?? "us-east-1",
    endpoint: settings.endpoint,
    forcePathStyle: settings.forcePathStyle,
    credentials: settings.accessKeyId && settings.secretAccessKey ? { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey } : undefined,
    maxAttempts: 5,
    retryMode: "adaptive",
    requestHandler: requestHandler ?? new FetchHttpHandler({ requestTimeout: requestTimeoutMs }),
  });
  // S3-compatible stores such as RustFS require Content-MD5 on DeleteObjects.
  client.middlewareStack.add((next) => async args => {
    const request = args.request;
    if (HttpRequest.isInstance(request) && request.method === "POST" && "delete" in request.query) {
      const body = request.body;
      const bytes = typeof body === "string" ? Buffer.from(body) : body instanceof Uint8Array ? Buffer.from(body) : undefined;
      if (bytes) request.headers["content-md5"] = createHash("md5").update(bytes).digest("base64");
    }
    return next(args);
  }, { name: "contentMd5ForDeleteObjects", step: "build", priority: "low", override: true });

  async function withS3Timeout<T>(operation: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error(`S3 ${operation} timed out after ${operationTimeoutMs}ms`)), operationTimeoutMs);
    const startedAt = Date.now();
    try { return await run(controller.signal); }
    finally {
      clearTimeout(timeout);
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs > 5000) settings.logger?.info("s3_operation_slow", { operation, elapsedMs });
    }
  }

  async function sendS3<O>(command: { readonly input: ServiceInputTypes }, operation: string): Promise<O> {
    return withS3Timeout(operation, signal => client.send(command as never, { abortSignal: signal }) as Promise<O>);
  }

  async function listObjects(prefix: string) {
    const keys: string[] = [];
    let continuationToken: string | undefined;
    do {
      const page = await sendS3<{ Contents?: Array<{ Key?: string }>; NextContinuationToken?: string }>(
        new ListObjectsV2Command({ Bucket: settings.bucket, Prefix: prefix, ContinuationToken: continuationToken, MaxKeys: 1000 }),
        "list-archive-objects",
      );
      keys.push(...(page.Contents ?? []).flatMap(item => item.Key ? [item.Key] : []));
      continuationToken = page.NextContinuationToken;
      if (keys.length > maxListed) throw new ApplicationError("PAYLOAD_TOO_LARGE", `The prefix holds more than ${maxListed} objects`, { prefix, limit: maxListed });
    } while (continuationToken);
    return keys;
  }

  /** Lists the immediate sub-folders (`CommonPrefixes`) of a prefix without listing their contents. */
  async function listPrefixes(prefix: string) {
    const folder = !prefix || prefix.endsWith("/") ? prefix : `${prefix}/`;
    const prefixes: string[] = [];
    let continuationToken: string | undefined;
    do {
      const page = await sendS3<{ CommonPrefixes?: Array<{ Prefix?: string }>; NextContinuationToken?: string }>(
        new ListObjectsV2Command({ Bucket: settings.bucket, Prefix: folder, Delimiter: "/", ContinuationToken: continuationToken, MaxKeys: 1000 }),
        "list-prefixes",
      );
      prefixes.push(...(page.CommonPrefixes ?? []).flatMap(item => item.Prefix ? [item.Prefix] : []));
      continuationToken = page.NextContinuationToken;
      if (prefixes.length > maxListed) throw new ApplicationError("PAYLOAD_TOO_LARGE", `The prefix holds more than ${maxListed} folders`, { prefix, limit: maxListed });
    } while (continuationToken);
    return prefixes;
  }

  async function getObjectStream(key: string) {
    const result = await sendS3<{ Body?: unknown }>(new GetObjectCommand({ Bucket: settings.bucket, Key: key }), "get-archive-object");
    const body = result.Body as { pipe?: unknown; getReader?: unknown } | undefined;
    if (body && typeof body.pipe === "function") return failWhenIdle(body as Readable, requestTimeoutMs, key);
    if (body && typeof body.getReader === "function") return failWhenIdle(Readable.fromWeb(body as NodeReadableStream), requestTimeoutMs, key);
    throw new Error(`S3 object ${key} has no readable body`);
  }

  const store = new S3Store({
    adapter: {
      async headBucket() { await sendS3(new HeadBucketCommand({ Bucket: settings.bucket }), "head-bucket"); },
      async createBucket() { await sendS3(new CreateBucketCommand({ Bucket: settings.bucket }), "create-bucket"); },
      async putObject(key, body, contentType) { await sendS3(new PutObjectCommand({ Bucket: settings.bucket, Key: key, Body: body, ContentType: contentType }), "put-json"); },
      async getObject(key) {
        return withS3Timeout("get-json", async signal => {
          const result = await client.send(new GetObjectCommand({ Bucket: settings.bucket, Key: key }), { abortSignal: signal });
          return result.Body ? result.Body.transformToString("utf-8") : undefined;
        });
      },
      signGet(key, expiresInSeconds, options) {
        const disposition = options?.filename ? `attachment; filename="${options.filename.replace(/["\\\r\n]/g, "_")}"` : undefined;
        return getSignedUrl(client, new GetObjectCommand({ Bucket: settings.bucket, Key: key, ...(disposition ? { ResponseContentDisposition: disposition } : {}) }), { expiresIn: expiresInSeconds });
      },
      async list(prefix, continuationToken) {
        const page = await sendS3<{ Contents?: Array<{ Key?: string }>; NextContinuationToken?: string }>(new ListObjectsV2Command({ Bucket: settings.bucket, Prefix: prefix, ContinuationToken: continuationToken }), "list-delete-prefix");
        return { keys: (page.Contents ?? []).flatMap(item => item.Key ? [item.Key] : []), nextToken: page.NextContinuationToken };
      },
      async deleteObject(key) { await sendS3(new DeleteObjectCommand({ Bucket: settings.bucket, Key: key }), "delete-object"); },
      async deleteObjects(keys) {
        if (!keys.length) return;
        const result = await sendS3<{ Errors?: Array<{ Key?: string; Code?: string; Message?: string }> }>(
          new DeleteObjectsCommand({ Bucket: settings.bucket, Delete: { Objects: keys.map(Key => ({ Key })), Quiet: true } }),
          "delete-objects",
        );
        if (result.Errors?.length) throw new Error(`S3 failed to delete ${result.Errors.length} object(s): ${result.Errors.slice(0, 5).map(item => `${item.Key ?? "unknown"} (${item.Code ?? item.Message ?? "unknown error"})`).join(", ")}`);
      },
    },
    autoCreateBucket: settings.autoCreateBucket,
    expiresInSeconds: settings.signedUrlExpiresInSeconds ?? 900,
  });

  return {
    bucket: settings.bucket,
    objectKey: (...parts: string[]) => [settings.prefix ?? "", ...parts].map(trimSlashes).filter(Boolean).join("/"),
    async ensureBucket() {
      try { await store.ensureBucket(); }
      catch (error) { throw new ApplicationError("UNAVAILABLE", `Cannot access S3 bucket ${settings.bucket}; autoCreateBucket only permits creation after a 404`, undefined, { cause: error }); }
    },
    checkBucket: () => store.headBucket(),
    signedDownload: (key: string, filename?: string) => store.signedDownload(key, filename),
    listObjects,
    listPrefixes,
    getObjectStream,
    putJson: (key: string, value: unknown) => store.putJson(key, value, true),
    putJsonCompact: (key: string, value: unknown) => store.putJson(key, value, false),
    /**
     * Uploads a stream (or bytes) in parts, so a large export never has to fit in memory. Needs the optional peer `@aws-sdk/lib-storage`.
     * `onBytes` is called as data is read, for example to count the size without buffering it.
     */
    async putStream(key: string, body: Readable | Uint8Array | string, contentType: string, options: { partSizeBytes?: number; onBytes?: (total: number) => void } = {}): Promise<void> {
      const { Upload } = await import("@aws-sdk/lib-storage");
      const upload = new Upload({ client, params: { Bucket: settings.bucket, Key: key, Body: body, ContentType: contentType }, partSize: options.partSizeBytes ?? 8 * 1024 * 1024, queueSize: 2, leavePartsOnError: false });
      if (options.onBytes) upload.on("httpUploadProgress", progress => options.onBytes!(progress.loaded ?? 0));
      await upload.done();
    },
    /** Stores arbitrary bytes or text, for example a generated workbook. */
    putObject: (key: string, body: string | Uint8Array, contentType: string) => store.putObject(key, body, contentType),
    deletePrefix: (prefix: string) => store.deletePrefix(prefix, settings.isDeletablePrefix ?? (() => false)),
    getJson: <T>(key: string) => store.getJson<T>(key),
    async getJsonIfExists<T>(key: string): Promise<T | undefined> {
      try { return await store.getJson<T>(key); }
      catch (error) {
        if (error instanceof ObjectNotFoundError) return undefined;
        const value = error as { name?: string; statusCode?: number; $metadata?: { httpStatusCode?: number } };
        if (value.name === "NoSuchKey" || value.name === "NotFound" || value.statusCode === 404 || value.$metadata?.httpStatusCode === 404) return undefined;
        throw error;
      }
    },
  };
}

export type AwsObjectStorage = ReturnType<typeof createAwsObjectStorage>;
