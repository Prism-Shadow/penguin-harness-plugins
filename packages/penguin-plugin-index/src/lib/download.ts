/**
 * Streams an HTTP(S) response body directly to a scratch file while computing its SHA-512
 * integrity and byte count, so large tarballs are never buffered whole in memory.
 */
import { createHash } from "node:crypto";
import { open, rm, type FileHandle } from "node:fs/promises";

/** Default overall deadline for a single tarball download (no listing size cap). */
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

export interface DownloadResult {
  size: number;
  integrity: string;
}

export interface DownloadOptions {
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  redirect?: RequestInit["redirect"];
  signal?: AbortSignal;
  timeoutMs?: number;
}

function cancelBestEffort(
  stream: { cancel(): Promise<unknown>; locked?: boolean } | null | undefined,
): void {
  if (!stream || stream.locked) return;
  try {
    void Promise.resolve(stream.cancel()).catch(() => {});
  } catch {
    // Best-effort nonblocking cancellation.
  }
}

/** Races `promise` against `signal` so a fetch or stream ignoring abort cannot hang cleanup. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.finally(() => signal.removeEventListener("abort", onAbort)).then(resolve, reject);
  });
}

/**
 * Fetches `url` and streams the response body to `destPath`, hashing SHA-512 on the fly.
 * Enforces caller cancellation and an overall deadline, canceling the stream without blocking
 * and removing any partial file on error or abort.
 */
export async function downloadToFile(
  url: string,
  destPath: string,
  {
    fetchImpl = fetch,
    headers,
    redirect,
    signal,
    timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  }: DownloadOptions = {},
): Promise<DownloadResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: AbortSignal | undefined;
  if (!signal?.aborted && Number.isFinite(timeoutMs)) {
    const tc = new AbortController();
    const expire = () =>
      tc.abort(
        Object.assign(new Error(`${url} timed out after ${timeoutMs}ms`), { name: "TimeoutError" }),
      );
    if (timeoutMs <= 0) expire();
    else (timer = setTimeout(expire, timeoutMs)).unref?.();
    deadline = tc.signal;
  }
  const active = signal && deadline ? AbortSignal.any([signal, deadline]) : (signal ?? deadline);

  let res: Response | undefined;
  let file: FileHandle | undefined;
  try {
    active?.throwIfAborted();
    const req = Promise.resolve(
      fetchImpl(url, {
        ...(active ? { signal: active } : {}),
        ...(headers !== undefined ? { headers } : {}),
        ...(redirect !== undefined ? { redirect } : {}),
      }),
    );
    void req.then(
      (r) => {
        if (active?.aborted) cancelBestEffort(r.body);
      },
      () => {},
    );
    res = await raceAbort(req, active);
    if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
    active?.throwIfAborted();

    const hash = createHash("sha512");
    let size = 0;
    file = await open(destPath, "w");
    if (res.body) {
      const reader = res.body.getReader();
      try {
        for (;;) {
          const step = await raceAbort(reader.read(), active);
          if (step.done) break;
          active?.throwIfAborted();
          const chunk = step.value;
          size += chunk.byteLength;
          hash.update(chunk);
          let off = 0;
          while (off < chunk.byteLength) {
            const { bytesWritten } = await file.write(chunk, off, chunk.byteLength - off);
            if (bytesWritten <= 0) throw new Error(`short write to ${destPath}`);
            off += bytesWritten;
          }
        }
        reader.releaseLock();
      } catch (readErr) {
        cancelBestEffort(reader);
        throw readErr;
      }
    }
    active?.throwIfAborted();
    await file.close();
    file = undefined;
    return { size, integrity: `sha512-${hash.digest("base64")}` };
  } catch (err) {
    cancelBestEffort(res?.body);
    if (file) {
      await file.close().catch(() => {});
      await rm(destPath, { force: true }).catch(() => {});
    }
    if (active?.aborted && active.reason instanceof Error) throw active.reason;
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
