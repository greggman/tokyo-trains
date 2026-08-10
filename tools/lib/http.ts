import {createWriteStream} from 'node:fs';
import {stat, rename, writeFile} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {join, basename} from 'node:path';
import {ensureDir} from './paths.ts';

/** Be a polite client: these are free public services run by other people. */
const USER_AGENT = 'tokyo-trains/0.0.1 (open data viewer; https://github.com/)';
const RETRIES = 3;

export function log(...args: unknown[]): void {
  console.log(...args);
}

export async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string) {
    super(`HTTP ${status} for ${url}`);
    this.status = status;
    this.url = url;
  }
  /** 4xx means we asked the wrong question; asking again will not help. */
  get retryable(): boolean {
    return this.status < 400 || this.status >= 500;
  }
}

async function withRetry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (err instanceof HttpError && !err.retryable) break;
      if (attempt < RETRIES) {
        const backoff = 500 * 2 ** (attempt - 1);
        log(
          `  retry ${attempt}/${RETRIES - 1} for ${what} in ${backoff}ms — ${err}`,
        );
        await sleep(backoff);
      }
    }
  }
  throw lastError instanceof HttpError
    ? lastError
    : new Error(`${what} failed after ${RETRIES} attempts: ${lastError}`);
}

export async function fetchJson<T>(url: string): Promise<T> {
  return withRetry(url, async () => {
    const res = await fetch(url, {headers: {'user-agent': USER_AGENT}});
    if (!res.ok) throw new HttpError(res.status, url);
    return (await res.json()) as T;
  });
}

/** Write JSON with stable key order at the top level so diffs stay readable. */
export async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

export interface DownloadOptions {
  name?: string;
  /**
   * Treat 404 as "this file legitimately does not exist" and return null rather
   * than throwing — e.g. coastline data for a landlocked prefecture.
   */
  optional?: boolean;
}

/**
 * Download to `dir`, skipping if the file is already present. Downloads land in a
 * `.part` file first so an interrupted run never leaves a truncated file that a
 * later run would happily treat as complete.
 */
export async function download(
  url: string,
  dir: string,
  opts: DownloadOptions = {},
): Promise<string | null> {
  await ensureDir(dir);
  const target = join(dir, opts.name ?? basename(new URL(url).pathname));

  if (await exists(target)) {
    const {size} = await stat(target);
    log(`  cached ${basename(target)} (${bytes(size)})`);
    return target;
  }

  try {
    return await withRetry(url, async () => {
      const res = await fetch(url, {headers: {'user-agent': USER_AGENT}});
      if (!res.ok) throw new HttpError(res.status, url);
      if (!res.body) throw new Error('empty response body');

      const part = `${target}.part`;
      await pipeline(Readable.fromWeb(res.body), createWriteStream(part));
      await rename(part, target);

      const {size} = await stat(target);
      log(`  fetched ${basename(target)} (${bytes(size)})`);
      return target;
    });
  } catch (err) {
    if (opts.optional && err instanceof HttpError && err.status === 404) {
      log(`  absent ${basename(target)} — not published for this area`);
      return null;
    }
    throw err;
  }
}
