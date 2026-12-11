/// <reference types="vite/client" />
// Edge-case tests for the desktop uploader's HTTP routes in convex/http.ts:
// POST /ingestion/check, /ingestion/upload-url, /ingestion/stage,
// /ingestion/skips, and the legacy POST /ingestion/upload route.
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { MAX_FILE_BYTES, MAX_LARGE_FILE_BYTES } from "./lib/ingestionClassify";

const modules = import.meta.glob("./**/*.ts");
type T = ReturnType<typeof convexTest<typeof schema.tables>>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const KEY = "k".repeat(40);
const HALDEN_FY = "Halden Foods/2025 - Jun 30";
const CEDARLINE_FY = "Cedarline Systems/2025 - Mar 31";
const NORTHGATE_FY = "Northgate Labs/2026 - Jul 31";
const ALL_JSON_ROUTES = [
  "/ingestion/check",
  "/ingestion/upload-url",
  "/ingestion/stage",
  "/ingestion/skips",
] as const;
const ALL_ROUTES = [...ALL_JSON_ROUTES, "/ingestion/upload"] as const;

async function setup() {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      authId: "http-edge-admin",
      role: "admin",
      firstName: "Dana",
      lastName: "Whitlock",
    });
    await ctx.db.insert("users", {
      authId: "http-edge-writer",
      role: "writer",
      firstName: "Sam",
      lastName: "Okafor",
    });
  });
  return {
    t,
    admin: t.withIdentity({ subject: "http-edge-admin" }),
  };
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text: string): Promise<string> {
  return await sha256HexBytes(new TextEncoder().encode(text));
}

async function uploadText(t: T, text: string) {
  const encoded = new TextEncoder().encode(text);
  const storageId = await t.run((ctx) => ctx.storage.store(new Blob([encoded])));
  return { storageId, hash: await sha256HexBytes(encoded), size: encoded.byteLength };
}

async function uploadBytes(t: T, bytes: Uint8Array) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const storageId = await t.run((ctx) => ctx.storage.store(new Blob([copy])));
  return { storageId, hash: await sha256HexBytes(copy), size: copy.byteLength };
}

async function rowAt(t: T, key: string) {
  return await t.run((ctx) =>
    ctx.db
      .query("ingestionItems")
      .withIndex("by_driveItemId", (q) => q.eq("driveItemId", key))
      .unique()
  );
}

async function stored(t: T, id: Id<"_storage">) {
  return await t.run((ctx) => ctx.db.system.get("_storage", id));
}

function postJson(
  t: T,
  route: string,
  body: unknown,
  headers: Record<string, string> = { Authorization: `Bearer ${KEY}` }
) {
  return t.fetch(route, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function validBodyFor(route: (typeof ALL_JSON_ROUTES)[number]) {
  switch (route) {
    case "/ingestion/check":
      return { files: [] };
    case "/ingestion/upload-url":
      return { count: 1 };
    case "/ingestion/stage":
      return { files: [] };
    case "/ingestion/skips":
      return { skips: [] };
  }
}

async function oldUpload(
  t: T,
  params: { path?: string; hash?: string; mtime?: string | number },
  body: BodyInit | null,
  headers: Record<string, string> = { Authorization: `Bearer ${KEY}` }
) {
  const query = new URLSearchParams();
  if (params.path !== undefined) query.set("path", params.path);
  if (params.hash !== undefined) query.set("hash", params.hash);
  if (params.mtime !== undefined) query.set("mtime", String(params.mtime));
  const qs = query.toString();
  return await t.fetch(`/ingestion/upload${qs ? `?${qs}` : ""}`, {
    method: "POST",
    headers,
    body,
  });
}

describe("bearer key authentication and configuration across all routes", () => {
  it("returns 503 on every route when INGEST_API_KEY is missing or shorter than 32 chars", async () => {
    const { t } = await setup();
    const body = "Halden notes";
    const hash = await sha256Hex(body);

    for (const badEnv of ["", "   ", "k".repeat(31), `  ${"k".repeat(31)}  `]) {
      vi.stubEnv("INGEST_API_KEY", badEnv);
      for (const route of ALL_JSON_ROUTES) {
        const res = await postJson(t, route, validBodyFor(route));
        expect(res.status, `${route} with env "${badEnv}"`).toBe(503);
      }
      const oldRes = await oldUpload(t, { path: `${HALDEN_FY}/a.docx`, hash, mtime: 1000 }, body);
      expect(oldRes.status, `/ingestion/upload with env "${badEnv}"`).toBe(503);
    }
  });

  it("rejects missing and wrong bearer keys with 401 on every route", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const body = "Halden notes";
    const hash = await sha256Hex(body);
    const badHeaders: Array<[string, Record<string, string>]> = [
      ["missing header", {}],
      ["empty header", { Authorization: "" }],
      ["wrong same-length key", { Authorization: `Bearer ${"x".repeat(40)}` }],
      ["off-by-one last char", { Authorization: `Bearer ${"k".repeat(39)}j` }],
      ["shorter prefix", { Authorization: `Bearer ${"k".repeat(39)}` }],
      ["longer key", { Authorization: `Bearer ${KEY}k` }],
    ];

    for (const [label, headers] of badHeaders) {
      for (const route of ALL_JSON_ROUTES) {
        const res = await postJson(t, route, validBodyFor(route), headers);
        expect(res.status, `${route} (${label})`).toBe(401);
      }
      const oldRes = await oldUpload(t, { path: `${HALDEN_FY}/a.docx`, hash, mtime: 1000 }, body, headers);
      expect(oldRes.status, `/ingestion/upload (${label})`).toBe(401);
    }
  });

  it("rejects malformed Authorization headers (Basic, lowercase bearer, missing token) with 401 on every route", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const body = "Halden notes";
    const hash = await sha256Hex(body);
    const malformed: Array<[string, Record<string, string>]> = [
      ["no Bearer prefix", { Authorization: KEY }],
      ["Basic scheme", { Authorization: `Basic ${KEY}` }],
      ["lowercase bearer scheme", { Authorization: `bearer ${KEY}` }],
      ["Bearer with no token", { Authorization: "Bearer" }],
      ["Bearer with spaces only", { Authorization: "Bearer    " }],
    ];

    for (const [label, headers] of malformed) {
      for (const route of ALL_JSON_ROUTES) {
        const res = await postJson(t, route, validBodyFor(route), headers);
        expect(res.status, `${route} (${label})`).toBe(401);
      }
      const oldRes = await oldUpload(t, { path: `${HALDEN_FY}/a.docx`, hash, mtime: 1000 }, body, headers);
      expect(oldRes.status, `/ingestion/upload (${label})`).toBe(401);
    }
  });

  it("accepts a 32-char key and trims whitespace around configured and presented tokens", async () => {
    const { t } = await setup();
    const minKey = "a".repeat(32);
    vi.stubEnv("INGEST_API_KEY", `  ${minKey}  `);

    const res = await postJson(t, "/ingestion/check", { files: [] }, { authorization: `Bearer   ${minKey}  ` });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [] });
  });
});

describe("wrong HTTP methods on uploader routes", () => {
  it("rejects GET, PUT, DELETE, PATCH, OPTIONS, and HEAD on all five routes", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    for (const route of ALL_ROUTES) {
      for (const method of ["GET", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"] as const) {
        const res = await t.fetch(route, { method, headers: { Authorization: `Bearer ${KEY}` } });
        expect(res.status, `${method} ${route}`).toBe(404);
      }
    }
  });
});

describe("non-JSON, empty, malformed, and oversized bodies", () => {
  it("returns 400 for non-JSON, empty, array, null, and primitive bodies on all four JSON routes", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const badBodies = ["", "   ", "not-json", "{broken", "[]", "null", "42", '"text"', "true"];

    for (const route of ALL_JSON_ROUTES) {
      for (const raw of badBodies) {
        const res = await t.fetch(route, {
          method: "POST",
          headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
          body: raw,
        });
        expect(res.status, `${route} body=${raw}`).toBe(400);
      }
    }
  });

  it("rejects empty body on legacy /ingestion/upload with 400 and skips > 15 MB body with 200", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const emptyHash = await sha256Hex("");

    const emptyRes = await oldUpload(t, { path: `${HALDEN_FY}/empty.docx`, hash: emptyHash, mtime: 1000 }, new Uint8Array(0));
    expect(emptyRes.status).toBe(400);

    // 15 MB + 1 byte on the old route is skipped before hashing.
    const bigBytes = new Uint8Array(MAX_FILE_BYTES + 1);
    const bigRes = await oldUpload(t, { path: `${HALDEN_FY}/big.pdf`, hash: "a".repeat(64), mtime: 1000 }, bigBytes);
    expect(bigRes.status).toBe(200);
    expect(await bigRes.json()).toEqual({ skipped: true, reason: "file too large" });
  });

  it("rejects an oversized JSON body on the JSON uploader routes instead of parsing it", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const hugePad = "x".repeat(2 * 1024 * 1024);

    const urlRes = await postJson(t, "/ingestion/upload-url", { count: 1, extra: hugePad });
    expect([400, 413]).toContain(urlRes.status);

    const checkRes = await postJson(t, "/ingestion/check", {
      files: [{ path: `${HALDEN_FY}/${hugePad}.docx`, size: 10, mtime: 1000 }],
    });
    expect([400, 413]).toContain(checkRes.status);
  });
});

describe("missing fields, wrong types, and count/list limits", () => {
  it("enforces count 0, 1, 25, 26 and rejects non-integer or wrong-type counts on /ingestion/upload-url", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    for (const bad of [{}, { count: 0 }, { count: -1 }, { count: 26 }, { count: 1.5 }, { count: "1" }, { count: null }, { count: true }]) {
      const res = await postJson(t, "/ingestion/upload-url", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }

    const one = await postJson(t, "/ingestion/upload-url", { count: 1 });
    expect(one.status).toBe(200);
    const oneBody = await one.json();
    expect(oneBody.urls).toHaveLength(1);
    expect(typeof oneBody.urls[0]).toBe("string");
    expect(oneBody.urls[0].length).toBeGreaterThan(0);

    const max = await postJson(t, "/ingestion/upload-url", { count: 25 });
    expect(max.status).toBe(200);
    expect((await max.json()).urls).toHaveLength(25);
  });

  it("enforces 500 vs 501 files and validates field types on /ingestion/check", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    for (const bad of [
      {},
      { files: "not-a-list" },
      { files: [null] },
      { files: ["path"] },
      { files: [{ size: 1, mtime: 1 }] },
      { files: [{ path: 123, size: 1, mtime: 1 }] },
      { files: [{ path: "a/b.docx", size: "1", mtime: 1 }] },
      { files: [{ path: "a/b.docx", size: 1, mtime: "1" }] },
      { files: [{ path: "a/b.docx", size: 1, mtime: 1, hash: 123 }] },
      { files: [{ path: "a/b.docx", size: 1, mtime: 1, hash: null }] },
    ]) {
      const res = await postJson(t, "/ingestion/check", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }

    const empty = await postJson(t, "/ingestion/check", { files: [] });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ results: [] });

    const exact500 = await postJson(t, "/ingestion/check", {
      files: Array.from({ length: 500 }, (_, i) => ({ path: `${HALDEN_FY}/f${i}.docx`, size: 10, mtime: 1000 })),
    });
    expect(exact500.status).toBe(200);
    expect((await exact500.json()).results).toHaveLength(500);

    const over500 = await postJson(t, "/ingestion/check", {
      files: Array.from({ length: 501 }, (_, i) => ({ path: `${HALDEN_FY}/f${i}.docx`, size: 10, mtime: 1000 })),
    });
    expect(over500.status).toBe(400);
  });

  it("enforces 50 vs 51 files and validates field types and batchKey on /ingestion/stage", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const validHash = await sha256Hex("Halden stage sample");

    for (const bad of [
      {},
      { files: "nope" },
      { files: [null] },
      { files: [{ path: "a/b.docx", size: 1, mtime: 1 }] },
      { files: [{ path: "a/b.docx", size: "1", mtime: 1, hash: validHash }] },
      { files: [{ path: "a/b.docx", size: 1, mtime: null, hash: validHash }] },
      { files: [{ path: "a/b.docx", size: 1, mtime: 1, hash: 42 }] },
      { files: [{ path: "a/b.docx", size: 1, mtime: 1, hash: validHash, storageId: null }] },
      { files: [{ path: "a/b.docx", size: 1, mtime: 1, hash: validHash, storageId: 123 }] },
      { batchKey: "", files: [] },
      { batchKey: "   ", files: [] },
      { batchKey: 123, files: [] },
      { batchKey: null, files: [] },
      { batchKey: "r".repeat(201), files: [] },
    ]) {
      const res = await postJson(t, "/ingestion/stage", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }

    const exact50 = await postJson(t, "/ingestion/stage", {
      batchKey: "r".repeat(200),
      files: Array.from({ length: 50 }, (_, i) => ({
        path: `${HALDEN_FY}/f${i}.docx`,
        size: 10,
        mtime: 1000,
        hash: validHash,
      })),
    });
    expect(exact50.status).toBe(200);
    const exact50Json = await exact50.json();
    expect(exact50Json.results).toHaveLength(50);
    expect(exact50Json.results[0]).toEqual({
      path: `${HALDEN_FY}/f0.docx`,
      outcome: "refused",
      reason: "bytes_missing",
    });

    const over50 = await postJson(t, "/ingestion/stage", {
      files: Array.from({ length: 51 }, (_, i) => ({
        path: `${HALDEN_FY}/f${i}.docx`,
        size: 10,
        mtime: 1000,
        hash: validHash,
      })),
    });
    expect(over50.status).toBe(400);
  });

  it("does not create a ghost importBatches row when /ingestion/stage is called with an empty files list", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const res = await postJson(t, "/ingestion/stage", { batchKey: "empty-stage-run", files: [] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [] });

    const batches = await t.run((ctx) => ctx.db.query("importBatches").collect());
    expect(batches).toEqual([]);
  });

  it("enforces 200 vs 201 skips, validates all 10 skip reasons and field types, and creates no batch for 0 skips", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    for (const bad of [
      {},
      { skips: "nope" },
      { skips: [null] },
      { skips: [{ path: "a/b.dwg" }] },
      { skips: [{ reason: "file_type" }] },
      { skips: [{ path: "a/b.dwg", reason: "unknown_reason" }] },
      { skips: [{ path: "a/b.dwg", reason: "file_type", size: "10" }] },
      { skips: [{ path: "a/b.dwg", reason: "file_type", size: null }] },
      { skips: [{ path: "a/b.dwg", reason: "file_type", detail: 99 }] },
      { skips: [{ path: "a/b.dwg", reason: "file_type", detail: null }] },
      { batchKey: "", skips: [] },
      { batchKey: "k".repeat(201), skips: [] },
    ]) {
      const res = await postJson(t, "/ingestion/skips", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }

    const empty = await postJson(t, "/ingestion/skips", { batchKey: "empty-skips", skips: [] });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ recorded: 0 });
    expect(await t.run((ctx) => ctx.db.query("importBatches").collect())).toEqual([]);

    const allReasons = [
      "file_type",
      "too_large",
      "empty",
      "junk",
      "unreadable",
      "upload_failed",
      "refused",
      "in_deleted",
      "excluded_folder",
      "read_failed",
    ] as const;

    const exact200 = await postJson(t, "/ingestion/skips", {
      batchKey: "run-200",
      skips: Array.from({ length: 200 }, (_, i) => ({
        path: `${HALDEN_FY}/skip-${i}.dwg`,
        size: i === 0 ? -5 : i,
        reason: allReasons[i % allReasons.length],
        detail: i === 1 ? "   " : i === 2 ? "d".repeat(600) : `detail ${i}`,
      })),
    });
    expect(exact200.status).toBe(200);
    expect(await exact200.json()).toEqual({ recorded: 200 });
    const skipRows = await t.run((ctx) => ctx.db.query("importSkips").collect());
    expect(skipRows).toHaveLength(200);
    expect(skipRows.find((r) => r.name === "skip-0.dwg")!.size).toBeUndefined();
    expect(skipRows.find((r) => r.name === "skip-1.dwg")!.detail).toBeUndefined();
    expect(skipRows.find((r) => r.name === "skip-2.dwg")!.detail).toHaveLength(500);

    const over200 = await postJson(t, "/ingestion/skips", {
      skips: Array.from({ length: 201 }, (_, i) => ({ path: `${HALDEN_FY}/x${i}.dwg`, reason: "file_type" })),
    });
    expect(over200.status).toBe(400);
  });
});

describe("/ingestion/check matching rules: size, mtime, hash, failed, and in_deleted", () => {
  it("matches by path+size+mtime within 2000 ms and reports changed when size or mtime drifts", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const path = `${HALDEN_FY}/Drafts/calibration.docx`;
    const mtime = 1_700_000_010_000;
    const bytes = await uploadText(t, "Halden calibration draft");

    const stageRes = await postJson(t, "/ingestion/stage", {
      batchKey: "check-run",
      files: [{ path, size: bytes.size, mtime, hash: bytes.hash, storageId: bytes.storageId }],
    });
    expect(stageRes.status).toBe(200);

    const checkRes = await postJson(t, "/ingestion/check", {
      files: [
        { path, size: bytes.size, mtime },
        { path, size: bytes.size, mtime: mtime + 1999 },
        { path, size: bytes.size, mtime: mtime - 1999 },
        { path, size: bytes.size, mtime: mtime + 2000 },
        { path, size: bytes.size, mtime: mtime - 2000 },
        { path, size: bytes.size + 1, mtime },
        { path, size: bytes.size - 1, mtime },
        { path: `${HALDEN_FY}/Drafts/never-seen.docx`, size: bytes.size, mtime },
      ],
    });
    expect(checkRes.status).toBe(200);
    expect((await checkRes.json()).results.map((r: { state: string }) => r.state)).toEqual([
      "here",
      "here",
      "here",
      "changed",
      "changed",
      "changed",
      "changed",
      "new",
    ]);
  });

  it("uses hash over size+mtime when hash is given, and falls back to size+mtime on blank hash", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const path = `${HALDEN_FY}/Drafts/hash-check.docx`;
    const mtime = 1_700_000_015_000;
    const bytes = await uploadText(t, "Halden hash check");
    const otherHash = await sha256Hex("Different bytes");

    await postJson(t, "/ingestion/stage", {
      batchKey: "hash-check-run",
      files: [{ path, size: bytes.size, mtime, hash: bytes.hash, storageId: bytes.storageId }],
    });

    const checkRes = await postJson(t, "/ingestion/check", {
      files: [
        // Matching uppercase trimmed hash overrides mismatched size and mtime.
        { path, size: 999999, mtime: 0, hash: `  ${bytes.hash.toUpperCase()}  ` },
        // Mismatched hash overrides matching size and mtime.
        { path, size: bytes.size, mtime, hash: otherHash },
        // Whitespace-only hash falls back to size + mtime.
        { path, size: bytes.size, mtime, hash: "   " },
        { path, size: bytes.size + 1, mtime, hash: "" },
      ],
    });
    expect(checkRes.status).toBe(200);
    expect((await checkRes.json()).results.map((r: { state: string }) => r.state)).toEqual([
      "here",
      "changed",
      "here",
      "changed",
    ]);
  });

  it("reports in_deleted for deleted and rejected items, and changed for modified content on a deleted path", async () => {
    const { t, admin } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const mtime = 1_700_000_020_000;

    const delPath = `${HALDEN_FY}/Drafts/deleted-doc.docx`;
    const delBytes = await uploadText(t, "Halden deleted draft");
    await postJson(t, "/ingestion/stage", {
      batchKey: "deleted-run",
      files: [{ path: delPath, size: delBytes.size, mtime, hash: delBytes.hash, storageId: delBytes.storageId }],
    });
    const delRow = (await rowAt(t, `local:${delPath}`))!;
    await t.mutation(internal.ingestion.markItemProcessed, { itemId: delRow._id, storageId: delBytes.storageId, text: "ok" });
    await admin.mutation(api.ingestion.removeItems, { ids: [delRow._id] });

    const rejPath = `${HALDEN_FY}/Drafts/rejected-doc.docx`;
    const rejBytes = await uploadText(t, "Halden rejected draft");
    await postJson(t, "/ingestion/stage", {
      batchKey: "deleted-run",
      files: [{ path: rejPath, size: rejBytes.size, mtime, hash: rejBytes.hash, storageId: rejBytes.storageId }],
    });
    const rejRow = (await rowAt(t, `local:${rejPath}`))!;
    await t.run((ctx) => ctx.db.patch(rejRow._id, { status: "rejected" }));

    const checkRes = await postJson(t, "/ingestion/check", {
      files: [
        { path: delPath, size: delBytes.size, mtime },
        { path: delPath, size: 0, mtime: 0, hash: delBytes.hash },
        { path: delPath, size: delBytes.size + 5, mtime: mtime + 5000 },
        { path: rejPath, size: rejBytes.size, mtime },
        { path: rejPath, size: 0, mtime: 0, hash: rejBytes.hash },
      ],
    });
    expect((await checkRes.json()).results.map((r: { state: string }) => r.state)).toEqual([
      "in_deleted",
      "in_deleted",
      "changed",
      "in_deleted",
      "in_deleted",
    ]);

    // Recording an in_deleted skip via /ingestion/skips links itemId even with Windows backslashes.
    const skipRes = await postJson(t, "/ingestion/skips", {
      batchKey: "deleted-run",
      skips: [{ path: delPath.replace(/\//g, "\\"), reason: "in_deleted" }],
    });
    expect(await skipRes.json()).toEqual({ recorded: 1 });
    const [skipRow] = await t.run((ctx) => ctx.db.query("importSkips").collect());
    expect(skipRow.itemId).toBe(delRow._id);
  });

  it("reports changed for failed and unattached discovered rows, and lets a failed row retry by reusing stored bytes", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const mtime = 1_700_000_025_000;

    const failPath = `${HALDEN_FY}/Drafts/failed-doc.docx`;
    const failBytes = await uploadText(t, "Halden failed draft");
    await postJson(t, "/ingestion/stage", {
      batchKey: "retry-run",
      files: [{ path: failPath, size: failBytes.size, mtime, hash: failBytes.hash, storageId: failBytes.storageId }],
    });
    const failRow = (await rowAt(t, `local:${failPath}`))!;
    await t.mutation(internal.ingestion.markItemFailed, { itemId: failRow._id, error: "Could not read" });

    const waitPath = `${HALDEN_FY}/Drafts/waiting-doc.docx`;
    const waitHash = await sha256Hex("Halden waiting bytes");
    await t.mutation(internal.ingestion.upsertDiscoveredItem, {
      driveItemId: `local:${waitPath}`,
      path: waitPath,
      name: "waiting-doc.docx",
      clientName: "Halden Foods",
      fiscalYearLabel: "2025 - Jun 30",
      fiscalYear: 2025,
      docKind: "supporting",
      size: 20,
      lastModifiedAt: mtime,
      contentHash: waitHash,
      pairGroupKey: "halden foods::2025",
    });

    const checkRes = await postJson(t, "/ingestion/check", {
      files: [
        { path: failPath, size: failBytes.size, mtime },
        { path: failPath, size: 0, mtime: 0, hash: failBytes.hash },
        { path: waitPath, size: 20, mtime },
      ],
    });
    expect((await checkRes.json()).results.map((r: { state: string }) => r.state)).toEqual([
      "changed",
      "changed",
      "changed",
    ]);

    const retryRes = await postJson(t, "/ingestion/stage", {
      batchKey: "retry-run",
      files: [{ path: failPath, size: failBytes.size, mtime, hash: failBytes.hash }],
    });
    expect(await retryRes.json()).toEqual({ results: [{ path: failPath, outcome: "staged" }] });
    expect((await rowAt(t, `local:${failPath}`))!.status).toBe("fetched");
    expect(await stored(t, failBytes.storageId)).not.toBeNull();
  });
});

describe("/ingestion/stage outcomes and every refusal reason", () => {
  it("returns staged, unchanged, and in_deleted, and replaces a deleted row when bytes change", async () => {
    const { t, admin } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const path = `${CEDARLINE_FY}/Drafts/notes.docx`;
    const mtime = 1_700_000_030_000;
    const v1 = await uploadText(t, "Cedarline v1");

    const staged = await postJson(t, "/ingestion/stage", {
      batchKey: "outcomes-run",
      files: [{ path, size: v1.size, mtime, hash: v1.hash, storageId: v1.storageId }],
    });
    expect(await staged.json()).toEqual({ results: [{ path, outcome: "staged" }] });

    const dupUpload = await uploadText(t, "Cedarline v1");
    const unchanged = await postJson(t, "/ingestion/stage", {
      batchKey: "outcomes-run",
      files: [{ path, size: dupUpload.size, mtime, hash: dupUpload.hash, storageId: dupUpload.storageId }],
    });
    expect(await unchanged.json()).toEqual({ results: [{ path, outcome: "unchanged" }] });
    expect(await stored(t, dupUpload.storageId)).toBeNull();
    expect(await stored(t, v1.storageId)).not.toBeNull();

    const row = (await rowAt(t, `local:${path}`))!;
    await t.mutation(internal.ingestion.markItemProcessed, { itemId: row._id, storageId: v1.storageId, text: "v1" });
    await admin.mutation(api.ingestion.removeItems, { ids: [row._id] });

    const reUpload = await uploadText(t, "Cedarline v1");
    const inDelWithUpload = await postJson(t, "/ingestion/stage", {
      batchKey: "outcomes-run",
      files: [{ path, size: reUpload.size, mtime, hash: reUpload.hash, storageId: reUpload.storageId }],
    });
    expect(await inDelWithUpload.json()).toEqual({ results: [{ path, outcome: "in_deleted" }] });
    expect(await stored(t, reUpload.storageId)).toBeNull();
    expect(await stored(t, v1.storageId)).not.toBeNull();

    const inDelReuse = await postJson(t, "/ingestion/stage", {
      batchKey: "outcomes-run",
      files: [{ path, size: v1.size, mtime, hash: v1.hash }],
    });
    expect(await inDelReuse.json()).toEqual({ results: [{ path, outcome: "in_deleted" }] });
    expect(await stored(t, v1.storageId)).not.toBeNull();

    const v2 = await uploadText(t, "Cedarline v2 updated");
    const replaced = await postJson(t, "/ingestion/stage", {
      batchKey: "outcomes-run",
      files: [{ path, size: v2.size, mtime: mtime + 5000, hash: v2.hash, storageId: v2.storageId }],
    });
    expect(await replaced.json()).toEqual({ results: [{ path, outcome: "staged" }] });
    expect((await rowAt(t, `local:${path}`))!).toMatchObject({ status: "fetched", storageId: v2.storageId });
    expect(await stored(t, v1.storageId)).toBeNull();
  });

  it("refuses nonexistent, malformed, wrong-table, and expired storageIds with reason missing", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const deletedBlob = await uploadText(t, "will be deleted");
    await t.run((ctx) => ctx.storage.delete(deletedBlob.storageId));

    const expiredBlob = await uploadText(t, "uploaded over an hour ago");
    vi.advanceTimersByTime(60 * 60 * 1000 + 1000);

    const anyRow = await uploadText(t, "anchor row");
    await postJson(t, "/ingestion/stage", {
      batchKey: "missing-run",
      files: [{ path: `${HALDEN_FY}/anchor.docx`, size: anyRow.size, mtime: 1000, hash: anyRow.hash, storageId: anyRow.storageId }],
    });
    const anchor = (await rowAt(t, `local:${HALDEN_FY}/anchor.docx`))!;

    const res = await postJson(t, "/ingestion/stage", {
      batchKey: "missing-run",
      files: [
        { path: `${HALDEN_FY}/bad-id.docx`, size: 10, mtime: 1000, hash: anyRow.hash, storageId: "not-a-valid-id" },
        { path: `${HALDEN_FY}/empty-id.docx`, size: 10, mtime: 1000, hash: anyRow.hash, storageId: "" },
        { path: `${HALDEN_FY}/wrong-table.docx`, size: 10, mtime: 1000, hash: anyRow.hash, storageId: anchor._id },
        { path: `${HALDEN_FY}/gone.docx`, size: deletedBlob.size, mtime: 1000, hash: deletedBlob.hash, storageId: deletedBlob.storageId },
        { path: `${HALDEN_FY}/expired.docx`, size: expiredBlob.size, mtime: 1000, hash: expiredBlob.hash, storageId: expiredBlob.storageId },
      ],
    });
    expect(await res.json()).toEqual({
      results: [
        { path: `${HALDEN_FY}/bad-id.docx`, outcome: "refused", reason: "missing" },
        { path: `${HALDEN_FY}/empty-id.docx`, outcome: "refused", reason: "missing" },
        { path: `${HALDEN_FY}/wrong-table.docx`, outcome: "refused", reason: "missing" },
        { path: `${HALDEN_FY}/gone.docx`, outcome: "refused", reason: "missing" },
        { path: `${HALDEN_FY}/expired.docx`, outcome: "refused", reason: "missing" },
      ],
    });
    // Refusing an expired upload never deletes it.
    expect(await stored(t, expiredBlob.storageId)).not.toBeNull();
  });

  it("refuses storageIds already held by ingestionItems, users, uploadClaims, or an earlier entry in the same request with in_use", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const usedBlob = await uploadText(t, "already staged blob");
    await postJson(t, "/ingestion/stage", {
      batchKey: "in-use-run",
      files: [{ path: `${HALDEN_FY}/used.docx`, size: usedBlob.size, mtime: 1000, hash: usedBlob.hash, storageId: usedBlob.storageId }],
    });

    const userPhotoBlob = await uploadText(t, "user avatar bytes");
    const claimedBlob = await uploadText(t, "claimed by page admin");
    await t.run(async (ctx) => {
      const admin = (await ctx.db.query("users").first())!;
      await ctx.db.patch(admin._id, { imageStorageId: userPhotoBlob.storageId });
      await ctx.db.insert("uploadClaims", {
        storageId: claimedBlob.storageId,
        userId: admin._id,
        claimedAt: Date.now(),
      });
    });

    const sharedFresh = await uploadText(t, "reused twice in one call");

    const res = await postJson(t, "/ingestion/stage", {
      batchKey: "in-use-run",
      files: [
        { path: `${HALDEN_FY}/reused-in-db.docx`, size: usedBlob.size, mtime: 1000, hash: usedBlob.hash, storageId: usedBlob.storageId },
        { path: `${HALDEN_FY}/user-photo.docx`, size: userPhotoBlob.size, mtime: 1000, hash: userPhotoBlob.hash, storageId: userPhotoBlob.storageId },
        { path: `${HALDEN_FY}/claimed.docx`, size: claimedBlob.size, mtime: 1000, hash: claimedBlob.hash, storageId: claimedBlob.storageId },
        { path: `${HALDEN_FY}/twice-a.docx`, size: sharedFresh.size, mtime: 1000, hash: sharedFresh.hash, storageId: sharedFresh.storageId },
        { path: `${HALDEN_FY}/twice-b.docx`, size: sharedFresh.size, mtime: 1000, hash: sharedFresh.hash, storageId: sharedFresh.storageId },
      ],
    });
    expect(await res.json()).toEqual({
      results: [
        { path: `${HALDEN_FY}/reused-in-db.docx`, outcome: "refused", reason: "in_use" },
        { path: `${HALDEN_FY}/user-photo.docx`, outcome: "refused", reason: "in_use" },
        { path: `${HALDEN_FY}/claimed.docx`, outcome: "refused", reason: "in_use" },
        { path: `${HALDEN_FY}/twice-a.docx`, outcome: "staged" },
        { path: `${HALDEN_FY}/twice-b.docx`, outcome: "refused", reason: "in_use" },
      ],
    });

    for (const id of [usedBlob.storageId, userPhotoBlob.storageId, claimedBlob.storageId, sharedFresh.storageId]) {
      expect(await stored(t, id)).not.toBeNull();
    }

    // Omitting storageId reuses stored bytes cleanly and records the real stored size, not the claimed size.
    const reuseRes = await postJson(t, "/ingestion/stage", {
      batchKey: "in-use-run",
      files: [{ path: `${HALDEN_FY}/copy-of-used.docx`, size: 99999, mtime: 2000, hash: usedBlob.hash }],
    });
    expect(await reuseRes.json()).toEqual({ results: [{ path: `${HALDEN_FY}/copy-of-used.docx`, outcome: "staged" }] });
    expect((await rowAt(t, `local:${HALDEN_FY}/copy-of-used.docx`))!).toMatchObject({
      storageId: usedBlob.storageId,
      size: usedBlob.size,
    });
  });

  it("handles duplicate paths and byte reuse within a single /ingestion/stage call", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const dup1 = await uploadText(t, "same file twice");
    const dup2 = await uploadText(t, "same file twice");

    const res = await postJson(t, "/ingestion/stage", {
      batchKey: "intra-call",
      files: [
        { path: `${HALDEN_FY}/dup.docx`, size: dup1.size, mtime: 1000, hash: dup1.hash, storageId: dup1.storageId },
        { path: `${HALDEN_FY}/dup.docx`, size: dup2.size, mtime: 1000, hash: dup2.hash, storageId: dup2.storageId },
        // Different path with omitted storageId reuses the blob staged earlier in the same call.
        { path: `${HALDEN_FY}/dup-copy.docx`, size: dup1.size, mtime: 1000, hash: dup1.hash },
      ],
    });
    expect(await res.json()).toEqual({
      results: [
        { path: `${HALDEN_FY}/dup.docx`, outcome: "staged" },
        { path: `${HALDEN_FY}/dup.docx`, outcome: "unchanged" },
        { path: `${HALDEN_FY}/dup-copy.docx`, outcome: "staged" },
      ],
    });
    expect(await stored(t, dup1.storageId)).not.toBeNull();
    expect(await stored(t, dup2.storageId)).toBeNull();
    expect((await rowAt(t, `local:${HALDEN_FY}/dup-copy.docx`))!.storageId).toBe(dup1.storageId);
  });

  it("refuses path, junk, type, hash, empty, and bytes_missing and deletes the caller's own refused uploads", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const bPath = await uploadText(t, "bad path");
    const bTraversal = await uploadText(t, "traversal only");
    const bJunkLock = await uploadText(t, "office lock");
    const bJunkHidden = await uploadText(t, "hidden folder");
    const bJunkMac = await uploadText(t, "macosx fork");
    const bType = await uploadText(t, "cad drawing");
    const bNoExt = await uploadText(t, "no extension");
    const bBadHashFmt = await uploadText(t, "malformed hash");
    const bWrongHash = await uploadText(t, "mismatched bytes");
    const bEmpty = await uploadBytes(t, new Uint8Array(0));
    const bSchemePd = await uploadText(t, "single segment scheme PD");
    const bSheet = await uploadText(t, "col1,col2\n1,2\n");
    const unknownHash = await sha256Hex("never uploaded anywhere");

    const res = await postJson(t, "/ingestion/stage", {
      batchKey: "refuse-run",
      files: [
        { path: "loose-file.docx", size: bPath.size, mtime: 1, hash: bPath.hash, storageId: bPath.storageId },
        { path: "../../..", size: bTraversal.size, mtime: 1, hash: bTraversal.hash, storageId: bTraversal.storageId },
        { path: `${HALDEN_FY}/~$Draft.docx`, size: bJunkLock.size, mtime: 1, hash: bJunkLock.hash, storageId: bJunkLock.storageId },
        { path: `${HALDEN_FY}/.hidden/notes.docx`, size: bJunkHidden.size, mtime: 1, hash: bJunkHidden.hash, storageId: bJunkHidden.storageId },
        { path: `${HALDEN_FY}/__MACOSX/notes.docx`, size: bJunkMac.size, mtime: 1, hash: bJunkMac.hash, storageId: bJunkMac.storageId },
        { path: `${HALDEN_FY}/blueprint.dwg`, size: bType.size, mtime: 1, hash: bType.hash, storageId: bType.storageId },
        { path: `${HALDEN_FY}/README`, size: bNoExt.size, mtime: 1, hash: bNoExt.hash, storageId: bNoExt.storageId },
        { path: `${HALDEN_FY}/bad-hash.docx`, size: bBadHashFmt.size, mtime: 1, hash: "not-hex", storageId: bBadHashFmt.storageId },
        { path: `${HALDEN_FY}/wrong-hash.docx`, size: bWrongHash.size, mtime: 1, hash: unknownHash, storageId: bWrongHash.storageId },
        { path: `${HALDEN_FY}/empty.docx`, size: 0, mtime: 1, hash: bEmpty.hash, storageId: bEmpty.storageId },
        { path: `${HALDEN_FY}/no-bytes.docx`, size: 10, mtime: 1, hash: unknownHash },
        { path: `${HALDEN_FY}/no-bytes-bad-hash.docx`, size: 10, mtime: 1, hash: "xyz" },
        {
          path: "04 CedarlineSystems 2025-03-31 T0.DW ColdChain.docx",
          size: bSchemePd.size,
          mtime: 1,
          hash: bSchemePd.hash,
          storageId: bSchemePd.storageId,
        },
        { path: `${HALDEN_FY}/costs.csv`, size: bSheet.size, mtime: 1, hash: bSheet.hash, storageId: bSheet.storageId },
      ],
    });
    expect(await res.json()).toEqual({
      results: [
        { path: "loose-file.docx", outcome: "refused", reason: "path" },
        { path: "../../..", outcome: "refused", reason: "path" },
        { path: `${HALDEN_FY}/~$Draft.docx`, outcome: "refused", reason: "junk" },
        { path: `${HALDEN_FY}/.hidden/notes.docx`, outcome: "refused", reason: "junk" },
        { path: `${HALDEN_FY}/__MACOSX/notes.docx`, outcome: "refused", reason: "junk" },
        { path: `${HALDEN_FY}/blueprint.dwg`, outcome: "refused", reason: "type" },
        { path: `${HALDEN_FY}/README`, outcome: "refused", reason: "type" },
        { path: `${HALDEN_FY}/bad-hash.docx`, outcome: "refused", reason: "hash" },
        { path: `${HALDEN_FY}/wrong-hash.docx`, outcome: "refused", reason: "hash" },
        { path: `${HALDEN_FY}/empty.docx`, outcome: "refused", reason: "empty" },
        { path: `${HALDEN_FY}/no-bytes.docx`, outcome: "refused", reason: "bytes_missing" },
        { path: `${HALDEN_FY}/no-bytes-bad-hash.docx`, outcome: "refused", reason: "hash" },
        { path: "04 CedarlineSystems 2025-03-31 T0.DW ColdChain.docx", outcome: "staged" },
        { path: `${HALDEN_FY}/costs.csv`, outcome: "staged" },
      ],
    });

    for (const id of [
      bPath.storageId,
      bTraversal.storageId,
      bJunkLock.storageId,
      bJunkHidden.storageId,
      bJunkMac.storageId,
      bType.storageId,
      bNoExt.storageId,
      bBadHashFmt.storageId,
      bWrongHash.storageId,
      bEmpty.storageId,
    ]) {
      expect(await stored(t, id)).toBeNull();
    }
    expect(await stored(t, bSchemePd.storageId)).not.toBeNull();
    expect(await stored(t, bSheet.storageId)).not.toBeNull();
  });

  it("enforces 15 MB limit on Word and spreadsheets and 50 MB limit on PDFs via /ingestion/stage", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const over15 = new Uint8Array(MAX_FILE_BYTES + 1);
    const docxBig = await uploadBytes(t, over15);
    const xlsxBig = await uploadBytes(t, over15);
    const pdfMid = await uploadBytes(t, over15);
    const pdfTooBig = await uploadBytes(t, new Uint8Array(MAX_LARGE_FILE_BYTES + 1));

    const res = await postJson(t, "/ingestion/stage", {
      batchKey: "size-run",
      files: [
        { path: `${HALDEN_FY}/big.docx`, size: docxBig.size, mtime: 1000, hash: docxBig.hash, storageId: docxBig.storageId },
        { path: `${HALDEN_FY}/big.xlsx`, size: xlsxBig.size, mtime: 1000, hash: xlsxBig.hash, storageId: xlsxBig.storageId },
        { path: `${HALDEN_FY}/scan-16mb.pdf`, size: pdfMid.size, mtime: 1000, hash: pdfMid.hash, storageId: pdfMid.storageId },
        { path: `${HALDEN_FY}/scan-51mb.pdf`, size: pdfTooBig.size, mtime: 1000, hash: pdfTooBig.hash, storageId: pdfTooBig.storageId },
      ],
    });
    expect(await res.json()).toEqual({
      results: [
        { path: `${HALDEN_FY}/big.docx`, outcome: "refused", reason: "size" },
        { path: `${HALDEN_FY}/big.xlsx`, outcome: "refused", reason: "size" },
        { path: `${HALDEN_FY}/scan-16mb.pdf`, outcome: "staged" },
        { path: `${HALDEN_FY}/scan-51mb.pdf`, outcome: "refused", reason: "size" },
      ],
    });
    expect(await stored(t, docxBig.storageId)).toBeNull();
    expect(await stored(t, xlsxBig.storageId)).toBeNull();
    expect(await stored(t, pdfMid.storageId)).not.toBeNull();
    expect(await stored(t, pdfTooBig.storageId)).toBeNull();

    // Trying to reuse the stored 16 MB PDF bytes as a .docx is refused for size without deleting the PDF blob.
    const reuseTooBig = await postJson(t, "/ingestion/stage", {
      batchKey: "size-run",
      files: [{ path: `${HALDEN_FY}/reused-16mb.docx`, size: pdfMid.size, mtime: 1000, hash: pdfMid.hash }],
    });
    expect(await reuseTooBig.json()).toEqual({
      results: [{ path: `${HALDEN_FY}/reused-16mb.docx`, outcome: "refused", reason: "size" }],
    });
    expect(await stored(t, pdfMid.storageId)).not.toBeNull();
  });
});

describe("batchKey grouping vs quiet-gap grouping", () => {
  it("groups files with the same batchKey across two runs hours apart, and separates distinct batchKeys", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const a = await uploadText(t, "Halden run-1 file A");
    await postJson(t, "/ingestion/stage", {
      batchKey: "win-run-42",
      files: [{ path: `${HALDEN_FY}/a.docx`, size: a.size, mtime: 1000, hash: a.hash, storageId: a.storageId }],
    });

    // Separate run 1 second later gets its own batch.
    vi.advanceTimersByTime(1000);
    const c = await uploadText(t, "Cedarline run-2 file C");
    await postJson(t, "/ingestion/stage", {
      batchKey: "win-run-43",
      files: [{ path: `${CEDARLINE_FY}/c.docx`, size: c.size, mtime: 1000, hash: c.hash, storageId: c.storageId }],
    });

    // Resume win-run-42 two hours later (well past the 10-minute quiet gap), uploading b fresh and trimming whitespace.
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    const b = await uploadText(t, "Halden run-1 file B after crash");
    const resumed = await postJson(t, "/ingestion/stage", {
      batchKey: "  win-run-42  ",
      files: [{ path: `${HALDEN_FY}/b.docx`, size: b.size, mtime: 2000, hash: b.hash, storageId: b.storageId }],
    });
    expect(await resumed.json()).toEqual({ results: [{ path: `${HALDEN_FY}/b.docx`, outcome: "staged" }] });

    await postJson(t, "/ingestion/skips", {
      batchKey: "win-run-42",
      skips: [{ path: `${HALDEN_FY}/cad.dwg`, size: 50, reason: "file_type" }],
    });

    const batches = await t.run((ctx) => ctx.db.query("importBatches").collect());
    expect(batches).toHaveLength(2);
    const run42 = batches.find((batch) => batch.batchKey === "win-run-42")!;
    const run43 = batches.find((batch) => batch.batchKey === "win-run-43")!;
    expect(run42).toMatchObject({ source: "uploader", added: 2, skipped: 1 });
    expect(run43).toMatchObject({ source: "uploader", added: 1 });
    expect((await rowAt(t, `local:${HALDEN_FY}/a.docx`))!.batchId).toBe(run42._id);
    expect((await rowAt(t, `local:${HALDEN_FY}/b.docx`))!.batchId).toBe(run42._id);
    expect((await rowAt(t, `local:${CEDARLINE_FY}/c.docx`))!.batchId).toBe(run43._id);
  });

  it("uses the 10-minute quiet gap for both /ingestion/stage and /ingestion/skips when batchKey is omitted", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const f1 = await uploadText(t, "quiet gap file 1");
    await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/g1.docx`, size: f1.size, mtime: 1000, hash: f1.hash, storageId: f1.storageId }],
    });

    // Exactly at 10 minutes (<= UPLOADER_BATCH_GAP_MS): same batch, including skips.
    vi.advanceTimersByTime(10 * 60 * 1000);
    const f2 = await uploadText(t, "quiet gap file 2");
    await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/g2.docx`, size: f2.size, mtime: 1000, hash: f2.hash, storageId: f2.storageId }],
    });
    await postJson(t, "/ingestion/skips", {
      skips: [{ path: `${HALDEN_FY}/g-skip.dwg`, reason: "file_type" }],
    });

    // 10 minutes + 1 ms after last file: new batch.
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    const f3 = await uploadText(t, "quiet gap file 3");
    await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/g3.docx`, size: f3.size, mtime: 1000, hash: f3.hash, storageId: f3.storageId }],
    });

    const batches = await t.run((ctx) => ctx.db.query("importBatches").collect());
    expect(batches).toHaveLength(2);
    const r1 = (await rowAt(t, `local:${HALDEN_FY}/g1.docx`))!;
    const r2 = (await rowAt(t, `local:${HALDEN_FY}/g2.docx`))!;
    const r3 = (await rowAt(t, `local:${HALDEN_FY}/g3.docx`))!;
    expect(r1.batchId).toBe(r2.batchId);
    expect(r3.batchId).not.toBe(r1.batchId);
    const firstBatch = batches.find((b) => b._id === r1.batchId)!;
    expect(firstBatch).toMatchObject({ added: 2, skipped: 1 });
  });

  it("keeps unkeyed quiet-gap uploads separate from a batchKey-named run arriving within 10 minutes", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const keyed = await uploadText(t, "named run file");
    await postJson(t, "/ingestion/stage", {
      batchKey: "named-run-1",
      files: [{ path: `${HALDEN_FY}/named.docx`, size: keyed.size, mtime: 1000, hash: keyed.hash, storageId: keyed.storageId }],
    });

    vi.advanceTimersByTime(60 * 1000);
    const legacyText = "legacy uploader file";
    const legacyHash = await sha256Hex(legacyText);
    const legacyRes = await oldUpload(
      t,
      { path: `${CEDARLINE_FY}/legacy.docx`, hash: legacyHash, mtime: 2000 },
      legacyText
    );
    expect(legacyRes.status).toBe(200);

    const namedRow = (await rowAt(t, `local:${HALDEN_FY}/named.docx`))!;
    const legacyRow = (await rowAt(t, `local:${CEDARLINE_FY}/legacy.docx`))!;
    expect(legacyRow.batchId).not.toBe(namedRow.batchId);

    const batches = await t.run((ctx) => ctx.db.query("importBatches").collect());
    expect(batches).toHaveLength(2);
    const namedBatch = batches.find((b) => b.batchKey === "named-run-1")!;
    expect(namedBatch.added).toBe(1);
  });

  it("keeps an ongoing unkeyed quiet-gap run in its own batch even after a batchKey run arrives", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const u1 = await uploadText(t, "unkeyed file 1");
    await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/u1.docx`, size: u1.size, mtime: 1000, hash: u1.hash, storageId: u1.storageId }],
    });

    vi.advanceTimersByTime(60 * 1000);
    const k1 = await uploadText(t, "keyed file 1");
    await postJson(t, "/ingestion/stage", {
      batchKey: "interleaved-run",
      files: [{ path: `${CEDARLINE_FY}/k1.docx`, size: k1.size, mtime: 1000, hash: k1.hash, storageId: k1.storageId }],
    });

    vi.advanceTimersByTime(60 * 1000);
    const u2 = await uploadText(t, "unkeyed file 2");
    await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/u2.docx`, size: u2.size, mtime: 1000, hash: u2.hash, storageId: u2.storageId }],
    });

    const u1Row = (await rowAt(t, `local:${HALDEN_FY}/u1.docx`))!;
    const u2Row = (await rowAt(t, `local:${HALDEN_FY}/u2.docx`))!;
    const k1Row = (await rowAt(t, `local:${CEDARLINE_FY}/k1.docx`))!;
    expect(u2Row.batchId).toBe(u1Row.batchId);
    expect(u2Row.batchId).not.toBe(k1Row.batchId);
  });
});

describe("Windows backslashes, unicode, trailing spaces, and very long paths", () => {
  it("normalizes Windows backslashes, unicode, and trailing spaces consistently across check, stage, and skips", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const mtime = 1_700_000_040_000;
    const rawWinPath = "Halden Foods \\ 2025 - Jun 30 \\ Café & R&D #1 (100%) \\ Résumé_项目.docx ";
    const canonicalPath = "Halden Foods/2025 - Jun 30/Café & R&D #1 (100%)/Résumé_项目.docx";
    const bytes = await uploadText(t, "Halden unicode notes");

    const stageRes = await postJson(t, "/ingestion/stage", {
      batchKey: "win-paths",
      files: [{ path: rawWinPath, size: bytes.size, mtime, hash: bytes.hash, storageId: bytes.storageId }],
    });
    expect(await stageRes.json()).toEqual({ results: [{ path: rawWinPath, outcome: "staged" }] });

    const row = (await rowAt(t, `local:${canonicalPath}`))!;
    expect(row).toMatchObject({ path: canonicalPath, name: "Résumé_项目.docx", clientName: "Halden Foods" });

    const altWin = "\\Halden Foods\\2025 - Jun 30\\Café & R&D #1 (100%)\\Résumé_项目.docx";
    const checkRes = await postJson(t, "/ingestion/check", {
      files: [
        { path: rawWinPath, size: bytes.size, mtime },
        { path: canonicalPath, size: bytes.size, mtime },
        { path: altWin, size: bytes.size, mtime },
      ],
    });
    expect(await checkRes.json()).toEqual({
      results: [
        { path: rawWinPath, state: "here" },
        { path: canonicalPath, state: "here" },
        { path: altWin, state: "here" },
      ],
    });

    const skipRes = await postJson(t, "/ingestion/skips", {
      batchKey: "win-paths",
      skips: [
        { path: "Halden Foods\\2025 - Jun 30\\Café\\drawing.dwg ", reason: "file_type" },
        { path: "Halden Foods/2025 - Jun 30/Café/drawing.dwg", reason: "file_type" },
      ],
    });
    expect(await skipRes.json()).toEqual({ recorded: 2 });
    const skipRows = await t.run((ctx) => ctx.db.query("importSkips").collect());
    expect(skipRows).toHaveLength(1);
    expect(skipRows[0].path).toBe("Halden Foods/2025 - Jun 30/Café/drawing.dwg");
  });

  it("handles the 1024-char cleaned path boundary on check, stage, skips, and legacy upload", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const prefix = `${NORTHGATE_FY}/`;
    const suffix = ".docx";
    const exact1024 = `${prefix}${"a".repeat(1024 - prefix.length - suffix.length)}${suffix}`;
    const over1024 = `${prefix}${"a".repeat(1025 - prefix.length - suffix.length)}${suffix}`;
    expect(exact1024.length).toBe(1024);
    expect(over1024.length).toBe(1025);

    const bOk = await uploadText(t, "exact 1024 path");
    const bLong = await uploadText(t, "too long path");

    const stageRes = await postJson(t, "/ingestion/stage", {
      batchKey: "long-paths",
      files: [
        { path: `  ${exact1024}  `, size: bOk.size, mtime: 1000, hash: bOk.hash, storageId: bOk.storageId },
        { path: over1024, size: bLong.size, mtime: 1000, hash: bLong.hash, storageId: bLong.storageId },
      ],
    });
    expect(await stageRes.json()).toEqual({
      results: [
        { path: `  ${exact1024}  `, outcome: "staged" },
        { path: over1024, outcome: "refused", reason: "path" },
      ],
    });
    expect(await stored(t, bLong.storageId)).toBeNull();

    const checkRes = await postJson(t, "/ingestion/check", {
      files: [
        { path: exact1024, size: bOk.size, mtime: 1000 },
        { path: over1024, size: bLong.size, mtime: 1000 },
      ],
    });
    expect(await checkRes.json()).toEqual({
      results: [
        { path: exact1024, state: "here" },
        { path: over1024, state: "new" },
      ],
    });

    const oldTooLong = await oldUpload(t, { path: over1024, hash: await sha256Hex("x"), mtime: 1000 }, "x");
    expect(oldTooLong.status).toBe(400);

    const skipRes = await postJson(t, "/ingestion/skips", {
      batchKey: "long-paths",
      skips: [{ path: over1024, reason: "refused", detail: "Path too long" }],
    });
    expect(await skipRes.json()).toEqual({ recorded: 1 });
    const [skipRow] = await t.run((ctx) => ctx.db.query("importSkips").collect());
    expect(skipRow.path).toHaveLength(1024);
  });

  it("strips traversal segments without escaping the relative root on both old and new routes", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const bytes = await uploadText(t, "traversal test");
    const staged = await postJson(t, "/ingestion/stage", {
      batchKey: "traversal-run",
      files: [
        {
          path: "Halden Foods\\..\\2025 - Jun 30\\.\\notes.docx",
          size: bytes.size,
          mtime: 1000,
          hash: bytes.hash,
          storageId: bytes.storageId,
        },
      ],
    });
    expect(await staged.json()).toEqual({
      results: [{ path: "Halden Foods\\..\\2025 - Jun 30\\.\\notes.docx", outcome: "staged" }],
    });
    expect(await rowAt(t, `local:${HALDEN_FY}/notes.docx`)).not.toBeNull();

    // Traversal down to a single non-PD file is rejected on the legacy route.
    const oldSingle = await oldUpload(t, { path: "../../secret.docx", hash: bytes.hash, mtime: 1000 }, "traversal test");
    expect(oldSingle.status).toBe(400);
  });
});

describe("legacy /ingestion/upload alongside the new routes", () => {
  it("validates query params, hash integrity, junk, and unsupported types on legacy /ingestion/upload", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const body = "Halden legacy report";
    const hash = await sha256Hex(body);

    expect((await oldUpload(t, { hash, mtime: 1000 }, body)).status).toBe(400);
    expect((await oldUpload(t, { path: "loose.docx", hash, mtime: 1000 }, body)).status).toBe(400);
    expect((await oldUpload(t, { path: `${HALDEN_FY}/a.docx`, hash: "short", mtime: 1000 }, body)).status).toBe(400);
    expect((await oldUpload(t, { path: `${HALDEN_FY}/a.docx`, hash: "f".repeat(64), mtime: 1000 }, body)).status).toBe(400);

    const junk = await oldUpload(t, { path: `${HALDEN_FY}/.DS_Store`, hash, mtime: 1000 }, body);
    expect(junk.status).toBe(200);
    expect(await junk.json()).toEqual({ skipped: true, reason: "system or hidden file" });

    const unsupported = await oldUpload(t, { path: `${HALDEN_FY}/model.dwg`, hash, mtime: 1000 }, body);
    expect(unsupported.status).toBe(200);
    expect(await unsupported.json()).toEqual({ skipped: true, reason: "unsupported file type" });
  });

  it("stages docx, spreadsheets, and single-segment scheme PDs on legacy /ingestion/upload and handles missing mtime and re-uploads", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const body = "Halden legacy report";
    const hash = await sha256Hex(body);

    // Uppercase hash and omitted mtime both succeed.
    const staged = await oldUpload(t, { path: `${HALDEN_FY}/Submitted/FinalPD.docx`, hash: hash.toUpperCase() }, body);
    expect(staged.status).toBe(200);
    expect(await staged.json()).toEqual({ staged: true, docKind: "pd", group: "halden foods::2025" });
    const firstRow = (await rowAt(t, `local:${HALDEN_FY}/Submitted/FinalPD.docx`))!;
    const firstStorageId = firstRow.storageId!;
    expect(firstRow.lastModifiedAt).toBe(Date.now());

    // Re-uploading the exact same bytes is an idempotent unchanged skip.
    const repeat = await oldUpload(t, { path: `${HALDEN_FY}/Submitted/FinalPD.docx`, hash, mtime: 1_700_000_050_000 }, body);
    expect(await repeat.json()).toEqual({ skipped: true, reason: "unchanged" });

    // Re-uploading modified bytes replaces the stored blob and frees the earlier one.
    const bodyV2 = "Halden legacy report v2";
    const hashV2 = await sha256Hex(bodyV2);
    const updated = await oldUpload(
      t,
      { path: `${HALDEN_FY}/Submitted/FinalPD.docx`, hash: hashV2, mtime: 1_700_000_055_000 },
      bodyV2
    );
    expect(await updated.json()).toEqual({ staged: true, docKind: "pd", group: "halden foods::2025" });
    expect(await stored(t, firstStorageId)).toBeNull();

    // Spreadsheets and single-segment scheme-named PDs work on the legacy route too.
    const csvBody = "item,hours\nR&D,40\n";
    const csvRes = await oldUpload(
      t,
      { path: `${HALDEN_FY}/hours.csv`, hash: await sha256Hex(csvBody), mtime: 1_700_000_050_000 },
      csvBody
    );
    expect(await csvRes.json()).toEqual({ staged: true, docKind: "supporting", group: "halden foods::2025" });

    const pdBody = "Northgate final PD";
    const pdRes = await oldUpload(
      t,
      {
        path: "02 NorthgateLabs 2026-07-31 T0.DW EnzymeYield.docx",
        hash: await sha256Hex(pdBody),
        mtime: 1_700_000_050_000,
      },
      pdBody
    );
    expect(await pdRes.json()).toEqual({ staged: true, docKind: "pd", group: "northgate labs::2026" });
  });

  it("cross-operates seamlessly: a file sent via legacy /ingestion/upload is recognized by /ingestion/check and /ingestion/stage", async () => {
    const { t, admin } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const winPath = "Cedarline Systems\\2025 - Mar 31\\Drafts\\cross-route.docx";
    const canonical = "Cedarline Systems/2025 - Mar 31/Drafts/cross-route.docx";
    const mtime = 1_700_000_060_000;
    const v1Text = "Cedarline cross-route v1";
    const v1Hash = await sha256Hex(v1Text);
    const v1Size = new TextEncoder().encode(v1Text).byteLength;

    const oldRes = await oldUpload(t, { path: winPath, hash: v1Hash, mtime }, v1Text);
    expect(oldRes.status).toBe(200);
    expect(await oldRes.json()).toMatchObject({ staged: true });

    const check1 = await postJson(t, "/ingestion/check", {
      files: [
        { path: canonical, size: v1Size, mtime },
        { path: winPath, size: v1Size, mtime: mtime + 500 },
        { path: canonical, size: 0, mtime: 0, hash: v1Hash },
        { path: canonical, size: v1Size + 1, mtime },
      ],
    });
    expect(await check1.json()).toEqual({
      results: [
        { path: canonical, state: "here" },
        { path: winPath, state: "here" },
        { path: canonical, state: "here" },
        { path: canonical, state: "changed" },
      ],
    });

    const stageSame = await postJson(t, "/ingestion/stage", {
      batchKey: "new-after-old",
      files: [{ path: canonical, size: v1Size, mtime, hash: v1Hash }],
    });
    expect(await stageSame.json()).toEqual({ results: [{ path: canonical, outcome: "unchanged" }] });

    const row = (await rowAt(t, `local:${canonical}`))!;
    const v1StorageId = row.storageId!;
    await t.mutation(internal.ingestion.markItemProcessed, { itemId: row._id, storageId: v1StorageId, text: v1Text });
    await admin.mutation(api.ingestion.removeItems, { ids: [row._id] });

    const checkDeleted = await postJson(t, "/ingestion/check", {
      files: [{ path: canonical, size: v1Size, mtime }],
    });
    expect(await checkDeleted.json()).toEqual({ results: [{ path: canonical, state: "in_deleted" }] });

    const v2 = await uploadText(t, "Cedarline cross-route v2 from new uploader");
    const stageV2 = await postJson(t, "/ingestion/stage", {
      batchKey: "new-after-old",
      files: [{ path: canonical, size: v2.size, mtime: mtime + 10_000, hash: v2.hash, storageId: v2.storageId }],
    });
    expect(await stageV2.json()).toEqual({ results: [{ path: canonical, outcome: "staged" }] });
    expect(await stored(t, v1StorageId)).toBeNull();

    // Nothing across any uploader route ever writes to Brain, clients, projects, or companyFiles.
    const elsewhere = await t.run(async (ctx) => ({
      brain: await ctx.db.query("brainSources").collect(),
      clients: await ctx.db.query("clients").collect(),
      projects: await ctx.db.query("projects").collect(),
      companyFiles: await ctx.db.query("companyFiles").collect(),
    }));
    expect(elsewhere).toEqual({ brain: [], clients: [], projects: [], companyFiles: [] });
  });

  it("handles an approved file edited via legacy /ingestion/upload and then checked via /ingestion/check", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const path = `${NORTHGATE_FY}/Drafts/approved-cross.docx`;
    const v1Text = "Northgate approved v1";
    const v1Hash = await sha256Hex(v1Text);
    await oldUpload(t, { path, hash: v1Hash, mtime: 10_000 }, v1Text);
    const row = (await rowAt(t, `local:${path}`))!;
    await t.run((ctx) => ctx.db.patch(row._id, { status: "approved", sheetTab: "approved" }));

    const v2Text = "Northgate approved v2 edited on disk";
    const v2Hash = await sha256Hex(v2Text);
    const v2Size = new TextEncoder().encode(v2Text).byteLength;
    const oldEdit = await oldUpload(t, { path, hash: v2Hash, mtime: 20_000 }, v2Text);
    expect(await oldEdit.json()).toEqual({ skipped: true, reason: "unchanged" });

    // Once flagged by the old route, the new /ingestion/check recognizes v2 as here and v3 as changed.
    const v3Hash = await sha256Hex("Northgate v3");
    const checkRes = await postJson(t, "/ingestion/check", {
      files: [
        { path, size: v2Size, mtime: 20_000 },
        { path, size: 0, mtime: 0, hash: v2Hash },
        { path, size: v2Size + 10, mtime: 30_000 },
        { path, size: 0, mtime: 0, hash: v3Hash },
      ],
    });
    expect((await checkRes.json()).results.map((r: { state: string }) => r.state)).toEqual([
      "here",
      "here",
      "changed",
      "changed",
    ]);
  });
});

describe("a stage call sent again after its reply was lost (Fable F19)", () => {
  it("answers unchanged for a storageId the same path and bytes already hold, without counting it twice or deleting it", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const path = `${NORTHGATE_FY}/Drafts/retry-after-lost-reply.docx`;
    const bytes = await uploadText(t, "Northgate draft sent once");
    const call = {
      batchKey: "lost-reply-run",
      files: [{ path, size: bytes.size, mtime: 1000, hash: bytes.hash, storageId: bytes.storageId }],
    };

    const first = await postJson(t, "/ingestion/stage", call);
    expect(await first.json()).toEqual({ results: [{ path, outcome: "staged" }] });
    // The reply never reached the uploader: it sends the same call again.
    const again = await postJson(t, "/ingestion/stage", call);
    expect(await again.json()).toEqual({ results: [{ path, outcome: "unchanged" }] });

    expect(await stored(t, bytes.storageId)).not.toBeNull();
    expect((await rowAt(t, `local:${path}`))!).toMatchObject({ storageId: bytes.storageId, contentHash: bytes.hash });
    const [batch] = await t.run((ctx) => ctx.db.query("importBatches").collect());
    expect(batch).toMatchObject({ batchKey: "lost-reply-run", added: 1, alreadyHere: 0 });

    // The same stored file sent for another path is still someone else's.
    const other = await postJson(t, "/ingestion/stage", {
      batchKey: "lost-reply-run",
      files: [{ path: `${NORTHGATE_FY}/Drafts/other.docx`, size: bytes.size, mtime: 1000, hash: bytes.hash, storageId: bytes.storageId }],
    });
    expect(await other.json()).toEqual({
      results: [{ path: `${NORTHGATE_FY}/Drafts/other.docx`, outcome: "refused", reason: "in_use" }],
    });
    // Other bytes claimed for the same path with that storageId: refused too.
    const otherHash = await sha256Hex("not these bytes");
    const wrongHash = await postJson(t, "/ingestion/stage", {
      batchKey: "lost-reply-run",
      files: [{ path, size: bytes.size, mtime: 1000, hash: otherHash, storageId: bytes.storageId }],
    });
    expect(await wrongHash.json()).toEqual({ results: [{ path, outcome: "refused", reason: "in_use" }] });
  });
});

describe("a file whose read failed on the server (Fable F6, server half)", () => {
  it("is changed to the uploader's check, so a run sends it once more and it is read again", async () => {
    const { t, admin } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const path = `${CEDARLINE_FY}/Drafts/stopped.docx`;
    const mtime = 1_700_000_000_000;
    const bytes = await uploadText(t, "Cedarline draft whose read stopped");
    await postJson(t, "/ingestion/stage", {
      batchKey: "first-run",
      files: [{ path, size: bytes.size, mtime, hash: bytes.hash, storageId: bytes.storageId }],
    });
    const row = (await rowAt(t, `local:${path}`))!;
    // The read stopped twice: the sweep fails it with "reading stopped".
    await t.run(async (ctx) => {
      await ctx.scheduler.cancel(row.readJobId!);
      await ctx.db.patch(row._id, { readRetriedAt: Date.now() });
    });
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await t.mutation(internal.ingestion.reapStuckReads, {});
    expect((await rowAt(t, `local:${path}`))!).toMatchObject({ status: "failed" });

    // Same size and time, or same hash: still "changed", never "here".
    const check = await postJson(t, "/ingestion/check", {
      files: [
        { path, size: bytes.size, mtime },
        { path, size: bytes.size, mtime, hash: bytes.hash },
      ],
    });
    expect(await check.json()).toEqual({
      results: [
        { path, state: "changed" },
        { path, state: "changed" },
      ],
    });
    // The page says the same: its bytes are stored, so no upload is needed.
    expect(
      await admin.query(api.ingestion.importFilesHere, { files: [{ path, hash: bytes.hash, size: bytes.size }] })
    ).toEqual([{ path, state: "bytes_known" }]);

    // The next run stages it with no bytes; the stored ones are read again.
    const again = await postJson(t, "/ingestion/stage", {
      batchKey: "second-run",
      files: [{ path, size: bytes.size, mtime, hash: bytes.hash }],
    });
    expect(await again.json()).toEqual({ results: [{ path, outcome: "staged" }] });
    const reread = (await rowAt(t, `local:${path}`))!;
    expect(reread).toMatchObject({ status: "fetched", storageId: bytes.storageId });
    expect(reread.error).toBeUndefined();
  });
});
