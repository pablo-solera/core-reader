import type { Response } from "express";
import type { ArchiveStream } from "../../../infrastructure/s3/archive.js";

/** Streams the ZIP into the response and stops reading from S3 as soon as the client goes away. */
export function pipeArchive(res: Response, archive: ArchiveStream): void {
  res.on("close", () => { if (!res.writableFinished) archive.abort(); });
  archive.stream.on("error", error => { res.destroy(error instanceof Error ? error : new Error(String(error))); });
  archive.stream.pipe(res);
  archive.start();
}
