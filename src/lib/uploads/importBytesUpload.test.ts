import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileOnce, retryDelayMs, UnreadableFileError, uploadBytes, uploadDeadlineMs, UPLOAD_TRIES } from "./originalUpload";

afterEach(() => {
  vi.useRealTimers();
});

/** Import uploads (2026-12-10): bytes read once, sent as a Blob, tried again after 1 s, 3 s and 9 s. */
describe("uploadBytes", () => {
  const body = new Blob([new Uint8Array([1, 2, 3])], { type: "application/pdf" });

  it("waits 1 s, 3 s and 9 s between tries, with a fresh URL each time, and says why it gave up", async () => {
    const waits: number[] = [];
    const urls: number[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new TypeError("Failed to fetch"));
    const error = vi.spyOn(console, "error");
    const result = await uploadBytes({
      body,
      nextUrl: async (attempt) => {
        urls.push(attempt);
        return `https://upload.test/${attempt}`;
      },
      fetch,
      sleep: async (ms) => void waits.push(ms),
      random: () => 0,
    });
    expect(result).toEqual({ ok: false, reason: "The connection dropped while sending the file." });
    expect(fetch).toHaveBeenCalledTimes(UPLOAD_TRIES);
    expect(waits).toEqual([1_000, 3_000, 9_000]);
    expect(urls).toEqual([0, 1, 2, 3]);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("sends the same in-memory bytes on every try, never a File", async () => {
    const sent: unknown[] = [];
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async (_url, init) => {
        sent.push(init?.body);
        return new Response("busy", { status: 503 });
      })
      .mockImplementationOnce(async (_url, init) => {
        sent.push(init?.body);
        return Response.json({ storageId: "storage-1" });
      });
    const result = await uploadBytes({ body, nextUrl: async () => "https://upload.test/x", fetch, sleep: async () => {} });
    expect(result).toEqual({ ok: true, storageId: "storage-1" });
    expect(sent).toEqual([body, body]);
    expect(sent.every((entry) => !(entry instanceof File))).toBe(true);
  });

  it("names a refusal by its status", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("no", { status: 413 }));
    const result = await uploadBytes({ body, nextUrl: async () => "u", fetch, sleep: async () => {}, tries: 1 });
    expect(result).toEqual({ ok: false, reason: "The upload was refused (HTTP 413)." });
  });

  it("stops at once when its owner cancels", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(uploadBytes({ body, nextUrl: async () => "u", fetch: vi.fn(), signal: controller.signal })).rejects.toThrow();
  });
});

describe("retryDelayMs and readFileOnce", () => {
  it("adds at most a fifth on top", () => {
    expect(retryDelayMs(1, () => 1)).toBe(1_200);
    expect(retryDelayMs(3, () => 0.5)).toBe(9_900);
  });

  it("turns a read failure into an UnreadableFileError", async () => {
    const broken = { arrayBuffer: () => Promise.reject(new DOMException("NotReadableError")) } as unknown as Blob;
    await expect(readFileOnce(broken)).rejects.toBeInstanceOf(UnreadableFileError);
    expect(new Uint8Array(await readFileOnce(new Blob([new Uint8Array([7])])))).toEqual(new Uint8Array([7]));
  });
});

/** FR-1 (2026-12-11): one try's deadline grows with the file, so a 50 MB PDF on a slow connection can finish. */
describe("uploadDeadlineMs and a big file's upload", () => {
  const MB = 1024 * 1024;

  it("allows 120 s for a small file and the time a 50 KB a second connection needs for a big one", () => {
    expect(uploadDeadlineMs(0)).toBe(120_000);
    expect(uploadDeadlineMs(Number.NaN)).toBe(120_000);
    expect(uploadDeadlineMs(1 * MB)).toBe(120_000);
    expect(uploadDeadlineMs(6 * MB)).toBe(122_880);
    // 50 MB at 50 KB a second: 1,024 s, about 17 minutes.
    expect(uploadDeadlineMs(50 * MB)).toBe(1_024_000);
  });

  /** A fetch that answers after `ms`, and stops when its signal aborts (as the browser's does). */
  function slowFetch(ms: number) {
    return vi.fn<typeof globalThis.fetch>(
      (_url, init) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(Response.json({ storageId: "storage-big" })), ms);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          });
        })
    );
  }

  it("lets a 50 MB upload that takes 10 minutes finish on its first try", async () => {
    vi.useFakeTimers();
    // Only its size is read here; the stand-in keeps 50 MB out of memory.
    const big = { size: 50 * MB, type: "application/pdf" } as Blob;
    const fetch = slowFetch(600_000);
    const promise = uploadBytes({ body: big, nextUrl: async () => "https://upload.test/big", fetch, tries: 1 });
    await vi.advanceTimersByTimeAsync(600_000);
    await expect(promise).resolves.toEqual({ ok: true, storageId: "storage-big" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("still stops a small file's try after 120 s", async () => {
    vi.useFakeTimers();
    const small = new Blob([new Uint8Array([1, 2, 3])], { type: "application/pdf" });
    const promise = uploadBytes({ body: small, nextUrl: async () => "https://upload.test/small", fetch: slowFetch(600_000), tries: 1 });
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(promise).resolves.toEqual({ ok: false, reason: "The upload took too long." });
  });
});
