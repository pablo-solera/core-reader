/** Runs `run` over the items with a bounded number of workers; the first failure stops the rest. When `shouldContinue` returns false the items not started are left out, so their results are `undefined`. */
export async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, run: (item: T, index: number) => Promise<R>): Promise<R[]>;
export async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, run: (item: T, index: number) => Promise<R>, shouldContinue: () => boolean): Promise<Array<R | undefined>>;
export async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, run: (item: T, index: number) => Promise<R>, shouldContinue: () => boolean = () => true): Promise<Array<R | undefined>> {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("concurrency must be a positive integer");
  const results = new Array<R | undefined>(items.length);
  let nextIndex = 0;
  let firstError: unknown;
  const worker = async () => {
    while (firstError === undefined && shouldContinue()) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try { results[index] = await run(items[index]!, index); }
      catch (error) { firstError = error; return; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (firstError !== undefined) throw firstError;
  return results;
}
