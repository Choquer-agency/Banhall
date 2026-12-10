import { describe, expect, it, vi } from "vitest";
import { readFileOnce, retryDelayMs, UnreadableFileError, uploadBytes, UPLOAD_TRIES } from "./originalUpload";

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
