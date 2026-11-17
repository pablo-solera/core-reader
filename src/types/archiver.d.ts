declare module "archiver" {
  import { Transform } from "node:stream";

  export interface Archive extends Transform {
    append(input: NodeJS.ReadableStream, data: { name: string }): this;
    finalize(): Promise<void>;
  }

  export class ZipArchive extends Transform implements Archive {
    constructor(options?: { zlib?: { level?: number } });
    append(input: NodeJS.ReadableStream, data: { name: string }): this;
    finalize(): Promise<void>;
  }
}
