import { ZipArchive } from "archiver";
import { RequestAbortedError } from "../../shared/retry.js";

const PREFETCH = 8;

export type ArchiveSource = {
  listObjects(prefix: string): Promise<string[]>;
  getObjectStream(key: string): Promise<NodeJS.ReadableStream>;
};

export type ArchiveStream = {
  stream: NodeJS.ReadableStream;
  start(): void;
  /** Stops the ZIP (for example when the client disconnected) and closes every S3 stream that is open. Safe to call more than once. */
  abort(): void;
};

type Destroyable = { destroy?: () => void };

/** Builds a ZIP of every object under the prefixes. Returns null when there is nothing to archive; call `start()` once the response is wired. */
export async function createArchiveStream(storage: ArchiveSource, prefixes: string[], objectPrefix: string): Promise<ArchiveStream | null> {
  const keys = new Set<string>();
  for (const prefix of prefixes) {
    for (const key of await storage.listObjects(prefix)) keys.add(key);
  }
  const toName = (key: string) => objectPrefix && key.startsWith(`${objectPrefix}/`) ? key.slice(objectPrefix.length + 1) : key;
  const entries = [...keys].sort().filter(key => {
    const relative = toName(key);
    return !relative.startsWith("/") && !relative.split(/[\\/]/).includes("..");
  });
  if (!entries.length) return null;
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const open = new Set<NodeJS.ReadableStream>();
  let aborted = false;
  let rejectPending: ((error: Error) => void) | undefined;
  const addEntry = (key: string, source: NodeJS.ReadableStream) => new Promise<void>((resolve, reject) => {
    const onEntry = () => { archive.off("error", onError); rejectPending = undefined; resolve(); };
    const onError = (error: Error) => { archive.off("entry", onEntry); rejectPending = undefined; reject(error); };
    rejectPending = error => { archive.off("entry", onEntry); archive.off("error", onError); reject(error); };
    archive.once("entry", onEntry);
    archive.once("error", onError);
    archive.append(source, { name: toName(key) });
  });
  const abort = () => {
    if (aborted) return;
    aborted = true;
    for (const stream of open) (stream as Destroyable).destroy?.();
    open.clear();
    archive.destroy();
    rejectPending?.(new RequestAbortedError());
  };
  const start = () => {
    // The objects are small and many, so the next ones are requested while the current one is being compressed;
    // they are still appended in sorted order, so the ZIP is identical to reading them one by one.
    const ahead: Promise<NodeJS.ReadableStream>[] = [];
    let nextToOpen = 0;
    const openAhead = () => {
      while (ahead.length < PREFETCH && nextToOpen < entries.length) {
        const opening = storage.getObjectStream(entries[nextToOpen++]!).then(stream => {
          if (aborted) (stream as Destroyable).destroy?.(); else open.add(stream);
          return stream;
        });
        opening.catch(() => undefined);
        ahead.push(opening);
      }
    };
    void (async () => {
      for (const key of entries) {
        if (aborted) return;
        openAhead();
        const source = await ahead.shift()!;
        await addEntry(key, source);
        open.delete(source);
      }
      if (!aborted) await archive.finalize();
    })().catch(error => {
      if (aborted) return;
      aborted = true;
      for (const stream of open) (stream as Destroyable).destroy?.();
      open.clear();
      for (const opening of ahead) void opening.then(stream => (stream as Destroyable).destroy?.(), () => undefined);
      archive.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  };
  return { stream: archive, start, abort };
}
