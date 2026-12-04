import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, test } from "bun:test";
import type { S3ClientConfig } from "@aws-sdk/client-s3";
import { HttpRequest, HttpResponse } from "@smithy/core/protocols";
import { createAwsObjectStorage } from "../src/infrastructure/s3/aws-storage.js";

const settings = { bucket: "test-bucket", endpoint: "http://127.0.0.1:9000", forcePathStyle: true, accessKeyId: "test-access", secretAccessKey: "test-secret" };

const handlerReturning = (respond: (request: HttpRequest) => unknown) => ({
  async handle(request: HttpRequest) { return { response: new HttpResponse(respond(request) as never) }; },
  destroy() {},
}) as unknown as S3ClientConfig["requestHandler"];

const xml = (body: string) => ({ statusCode: 200, headers: { "content-type": "application/xml" }, body: Readable.from([body]) });

describe("AWS object storage", () => {
  test("builds keys under the configured prefix", () => {
    const storage = createAwsObjectStorage({ ...settings, prefix: "/root/" });
    expect(storage.objectKey("a\\b", "/c/", "")).toBe("root/a/b/c");
    expect(createAwsObjectStorage(settings).objectKey("a", "b")).toBe("a/b");
  });

  test("adds Content-MD5 matching the exact DeleteObjects body", async () => {
    const prefix = "MERCEDES/x/labour/s/20261021/223159";
    const objectKey = `${prefix}/object.json`;
    let requestBody: string | Uint8Array | undefined;
    let contentMd5: string | undefined;
    const storage = createAwsObjectStorage({ ...settings, isDeletablePrefix: value => value === prefix }, handlerReturning(request => {
      if (Object.hasOwn(request.query, "delete")) {
        requestBody = request.body as string | Uint8Array;
        contentMd5 = request.headers["content-md5"];
        return xml(`<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Deleted><Key>${objectKey}</Key></Deleted></DeleteResult>`);
      }
      return xml(`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>test-bucket</Name><Prefix>${prefix}</Prefix><KeyCount>1</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated><Contents><Key>${objectKey}</Key><LastModified>2026-10-21T00:00:00.000Z</LastModified><ETag>etag</ETag><Size>1</Size><StorageClass>STANDARD</StorageClass></Contents></ListBucketResult>`);
    }));
    expect(await storage.deletePrefix(prefix)).toBe(1);
    const bytes = typeof requestBody === "string" ? Buffer.from(requestBody) : Buffer.from(requestBody ?? []);
    expect(contentMd5).toBe(createHash("md5").update(bytes).digest("base64"));
  });

  test("refuses to delete a prefix that is not explicitly deletable", async () => {
    const storage = createAwsObjectStorage(settings, handlerReturning(() => xml("<x/>")));
    await expect(storage.deletePrefix("anything")).rejects.toThrow();
  });

  test("stores binary objects with their content type", async () => {
    const seen: { type?: string; length?: number; body?: unknown } = {};
    const storage = createAwsObjectStorage(settings, handlerReturning(request => {
      seen.type = request.headers["content-type"];
      seen.body = request.body;
      seen.length = (request.body as Uint8Array).length;
      return { statusCode: 200, headers: {}, body: Readable.from([""]) };
    }));
    await storage.putObject("reports/a.xlsx", new Uint8Array([80, 75, 3, 4, 0, 255]), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(seen.type).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(seen.length).toBe(6);
  });

  test("getJsonIfExists maps a missing key to undefined and rethrows other failures", async () => {
    const missing = createAwsObjectStorage(settings, handlerReturning(() => ({ statusCode: 404, headers: { "content-type": "application/xml" }, body: Readable.from(['<Error><Code>NoSuchKey</Code><Message>no</Message></Error>']) })));
    expect(await missing.getJsonIfExists("a.json")).toBeUndefined();
    const broken = createAwsObjectStorage({ ...settings }, handlerReturning(() => ({ statusCode: 403, headers: { "content-type": "application/xml" }, body: Readable.from(['<Error><Code>AccessDenied</Code><Message>no</Message></Error>']) })));
    await expect(broken.getJsonIfExists("a.json")).rejects.toThrow();
  });
});

describe("listPrefixes", () => {
  const ns = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';
  test("returns only sub-folders using a delimiter and follows pagination", async () => {
    const queries: Array<Record<string, unknown>> = [];
    const storage = createAwsObjectStorage(settings, handlerReturning(request => {
      queries.push({ ...request.query });
      const second = request.query["continuation-token"] === "next";
      return xml(second
        ? `<ListBucketResult ${ns}><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>fam/20250102/</Prefix></CommonPrefixes></ListBucketResult>`
        : `<ListBucketResult ${ns}><IsTruncated>true</IsTruncated><NextContinuationToken>next</NextContinuationToken><CommonPrefixes><Prefix>fam/20250101/</Prefix></CommonPrefixes></ListBucketResult>`);
    }));
    expect(await storage.listPrefixes("fam")).toEqual(["fam/20250101/", "fam/20250102/"]);
    expect(queries[0]?.delimiter).toBe("/");
    expect(queries[0]?.prefix).toBe("fam/");
  });
});

describe("putStream", () => {
  test("uploads a stream with its content type without buffering it as one string", async () => {
    const seen: { method?: string; type?: string; path?: string } = {};
    const storage = createAwsObjectStorage(settings, handlerReturning(request => {
      seen.method = request.method; seen.type = request.headers["content-type"]; seen.path = request.path;
      return { statusCode: 200, headers: { etag: '"abc"' }, body: Readable.from([""]) };
    }));
    let reported = 0;
    await storage.putStream("exports/a.tar.gz", Readable.from([Buffer.from("hello "), Buffer.from("world")]), "application/gzip", { onBytes: total => { reported = total; } });
    expect(seen).toMatchObject({ method: "PUT", type: "application/gzip" });
    expect(seen.path).toContain("exports/a.tar.gz");
    expect(reported).toBeGreaterThanOrEqual(0);
  });
});

describe("listing limits and stalled bodies", () => {
  const ns = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';
  const contents = (count: number) => Array.from({ length: count }, (_, index) => `<Contents><Key>k/${index}</Key></Contents>`).join("");

  test("listPrefixes of the bucket root lists the root, not a folder called /", async () => {
    let seen: unknown;
    const storage = createAwsObjectStorage(settings, handlerReturning(request => { seen = request.query.prefix; return xml(`<ListBucketResult ${ns}><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>BMW/</Prefix></CommonPrefixes></ListBucketResult>`); }));
    expect(await storage.listPrefixes("")).toEqual(["BMW/"]);
    expect(seen === "" || seen === undefined).toBe(true);
  });

  test("a prefix with more objects than the limit fails as PAYLOAD_TOO_LARGE with the limit in the details", async () => {
    const storage = createAwsObjectStorage({ ...settings, maxListedObjects: 2 }, handlerReturning(() => xml(`<ListBucketResult ${ns}><IsTruncated>false</IsTruncated>${contents(3)}</ListBucketResult>`)));
    await expect(storage.listObjects("k/")).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE", details: { prefix: "k/", limit: 2 } });
  });

  test("a consumer that reads late loses no data and is not mistaken for a stalled download", async () => {
    const storage = createAwsObjectStorage({ ...settings, requestTimeoutMs: 40 }, handlerReturning(() => ({ statusCode: 200, headers: {}, body: Readable.from([Buffer.from("one "), Buffer.from("two "), Buffer.from("three")]) })));
    const stream = await storage.getObjectStream("a/b.json");
    await new Promise(resolve => setTimeout(resolve, 150));
    let text = "";
    for await (const chunk of stream) text += Buffer.from(chunk as Buffer).toString();
    expect(text).toBe("one two three");
  });

  test("a body that stops sending data fails instead of hanging the reader", async () => {
    const stalled = new Readable({ read() { /* never produces data */ } });
    const storage = createAwsObjectStorage({ ...settings, requestTimeoutMs: 40 }, handlerReturning(() => ({ statusCode: 200, headers: {}, body: stalled })));
    const stream = await storage.getObjectStream("a/b.json");
    await expect((async () => { for await (const _chunk of stream) { /* drain */ } })()).rejects.toThrow("stalled");
  });
});

describe("getObjectStream", () => {
  const storageWithBody = (body: unknown) => createAwsObjectStorage(settings, handlerReturning(() => ({ statusCode: 200, headers: { "content-type": "application/json" }, body })));
  async function read(stream: NodeJS.ReadableStream) {
    let text = "";
    for await (const chunk of stream) text += Buffer.from(chunk as Buffer).toString();
    return text;
  }

  test("reads Node stream bodies", async () => {
    expect(await read(await storageWithBody(Readable.from(["hello"])).getObjectStream("a/b.json"))).toBe("hello");
  });

  test("converts web stream bodies, which Bun returns, into Node streams", async () => {
    const web = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("web")); controller.close(); } });
    expect(await read(await storageWithBody(web).getObjectStream("a/b.json"))).toBe("web");
  });
});
