/// <reference types="vite/client" />
// Adversarial tests for the round 1 and round 2 fixes in convex/ingestion.ts and convex/http.ts:
// uploaderBatch grouping with/without batchKey, empty stage calls, JSON body and text caps,
// pageItemKey + changedAfterApprovalTo, storedPath on contextless re-stage, recordSkips
// delete-and-insert, reaper failRead "later" + delayed pair recheck, and rowHoldingUpload.
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { READING_STOPPED } from "./ingestion";
import { FRESH_UPLOAD_MS } from "./lib/storage";

const modules = import.meta.glob("./**/*.ts");
type T = ReturnType<typeof convexTest<typeof schema.tables>>;

const KEY = "k".repeat(40);
const HALDEN_FY = "Halden Foods/2025 - Jun 30";
const CEDARLINE_FY = "Cedarline Systems/2025 - Mar 31";
const NORTHGATE_FY = "Northgate Labs/2026 - Jul 31";
const UPLOADER_BATCH_GAP_MS = 10 * 60_000;
const JSON_BODY_MAX_BYTES = 2 * 1024 * 1024;
const JSON_TEXT_MAX_CHARS = 128 * 1024;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const admin1Id = await ctx.db.insert("users", {
      authId: "break-admin-1",
      role: "admin",
      firstName: "Dana",
      lastName: "Whitlock",
    });
    const admin2Id = await ctx.db.insert("users", {
      authId: "break-admin-2",
      role: "admin",
      firstName: "Morgan",
      lastName: "Kerr",
    });
    return { admin1Id, admin2Id };
  });
  return {
    t,
    ...ids,
    admin: t.withIdentity({ subject: "break-admin-1" }),
    admin2: t.withIdentity({ subject: "break-admin-2" }),
  };
}

async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function upload(t: T, input: string | Uint8Array) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const storageId = await t.run((ctx) => ctx.storage.store(new Blob([copy])));
  return { storageId, hash: await sha256Hex(copy), size: copy.byteLength };
}

function fileArg(
  path: string,
  bytes: { storageId?: Id<"_storage">; hash: string; size: number },
  extra: {
    name?: string;
    lastModifiedAt?: number;
    context?: {
      companyName?: string;
      fiscalYearLabel?: string;
      category?:
        | "final_pd"
        | "draft"
        | "review_copy"
        | "transcript"
        | "supporting"
        | "company_file"
        | "unknown";
    };
  } = {}
) {
  return {
    path,
    name: extra.name ?? path.split(/[\\/]/).pop() ?? "file.docx",
    size: bytes.size,
    lastModifiedAt: extra.lastModifiedAt ?? 1_700_000_000_000,
    hash: bytes.hash,
    ...(bytes.storageId ? { storageId: bytes.storageId } : {}),
    ...(extra.context !== undefined ? { context: extra.context } : {}),
  };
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
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function rowAt(t: T, driveItemId: string) {
  return await t.run((ctx) =>
    ctx.db
      .query("ingestionItems")
      .withIndex("by_driveItemId", (q) => q.eq("driveItemId", driveItemId))
      .unique()
  );
}

async function stored(t: T, id: Id<"_storage">) {
  return await t.run((ctx) => ctx.db.system.get("_storage", id));
}

describe("uploaderBatch grouping with and without batchKey", () => {
  it("looks past up to 49 intervening keyed runs for an open unnamed batch, and opens a new one past 50", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const first = await upload(t, "unnamed-start");
    const r1 = await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/first.docx`, size: first.size, mtime: 1000, hash: first.hash, storageId: first.storageId }],
    });
    expect(r1.status).toBe(200);

    const initialUnnamed = await t.run(async (ctx) => {
      const all = await ctx.db.query("importBatches").collect();
      return all.find((b) => b.source === "uploader" && b.batchKey === undefined)!;
    });
    expect(initialUnnamed.added).toBe(1);

    // Insert 49 newer keyed uploader batches within the 10-minute quiet gap.
    const baseNow = Date.now();
    await t.run(async (ctx) => {
      for (let i = 1; i <= 49; i++) {
        await ctx.db.insert("importBatches", {
          source: "uploader",
          batchKey: `keyed-run-${i}`,
          startedAt: baseNow + i,
          lastFileAt: baseNow + i,
          added: 1,
          alreadyHere: 0,
          failed: 0,
          read: 0,
          couldNotRead: 0,
        });
      }
    });

    vi.advanceTimersByTime(60_000);
    const second = await upload(t, "unnamed-within-49");
    const r2 = await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/second.docx`, size: second.size, mtime: 2000, hash: second.hash, storageId: second.storageId }],
    });
    expect(r2.status).toBe(200);

    // Should have rejoined the original unnamed batch.
    const after49 = await t.run((ctx) => ctx.db.get(initialUnnamed._id));
    expect(after49?.added).toBe(2);

    // Now move 50 keyed batches newer than the unnamed batch so the bounded scan (50) stops before it.
    const afterNow = Date.now();
    await t.run(async (ctx) => {
      const keyed = (await ctx.db.query("importBatches").collect()).filter((b) => b.batchKey !== undefined);
      for (let i = 0; i < keyed.length; i++) {
        await ctx.db.patch(keyed[i]!._id, { lastFileAt: afterNow + 100 + i });
      }
      await ctx.db.insert("importBatches", {
        source: "uploader",
        batchKey: "keyed-run-50",
        startedAt: afterNow + 200,
        lastFileAt: afterNow + 200,
        added: 1,
        alreadyHere: 0,
        failed: 0,
        read: 0,
        couldNotRead: 0,
      });
    });

    vi.advanceTimersByTime(10_000);
    const third = await upload(t, "unnamed-past-50");
    const r3 = await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/third.docx`, size: third.size, mtime: 3000, hash: third.hash, storageId: third.storageId }],
    });
    expect(r3.status).toBe(200);

    const unnamedBatches = await t.run(async (ctx) =>
      (await ctx.db.query("importBatches").collect()).filter((b) => b.source === "uploader" && b.batchKey === undefined)
    );
    expect(unnamedBatches).toHaveLength(2);
    expect(unnamedBatches.map((b) => b.added).sort()).toEqual([1, 2]);
  });

  it("honors the exact 10-minute quiet-gap boundary for unnamed runs while keyed runs rejoin hours later", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const a = await upload(t, "gap-a");
    await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/a.docx`, size: a.size, mtime: 1000, hash: a.hash, storageId: a.storageId }],
    });
    const k1 = await upload(t, "keyed-a");
    await postJson(t, "/ingestion/stage", {
      batchKey: "long-run-1",
      files: [{ path: `${CEDARLINE_FY}/k1.docx`, size: k1.size, mtime: 1000, hash: k1.hash, storageId: k1.storageId }],
    });

    // Exactly at UPLOADER_BATCH_GAP_MS (inclusive via gte): unnamed rejoins.
    vi.advanceTimersByTime(UPLOADER_BATCH_GAP_MS);
    const b = await upload(t, "gap-b");
    await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/b.docx`, size: b.size, mtime: 2000, hash: b.hash, storageId: b.storageId }],
    });
    const unnamedAtExact = await t.run(async (ctx) =>
      (await ctx.db.query("importBatches").collect()).filter((row) => row.source === "uploader" && row.batchKey === undefined)
    );
    expect(unnamedAtExact).toHaveLength(1);
    expect(unnamedAtExact[0]?.added).toBe(2);

    // 1 ms past UPLOADER_BATCH_GAP_MS: unnamed opens a new batch.
    vi.advanceTimersByTime(UPLOADER_BATCH_GAP_MS + 1);
    const c = await upload(t, "gap-c");
    await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/c.docx`, size: c.size, mtime: 3000, hash: c.hash, storageId: c.storageId }],
    });
    const unnamedPastGap = await t.run(async (ctx) =>
      (await ctx.db.query("importBatches").collect()).filter((row) => row.source === "uploader" && row.batchKey === undefined)
    );
    expect(unnamedPastGap).toHaveLength(2);

    // Three hours later: keyed run with surrounding spaces still rejoins "long-run-1".
    vi.advanceTimersByTime(3 * 60 * 60_000);
    const k2 = await upload(t, "keyed-b");
    const rKeyed = await postJson(t, "/ingestion/stage", {
      batchKey: "  long-run-1  ",
      files: [{ path: `${CEDARLINE_FY}/k2.docx`, size: k2.size, mtime: 4000, hash: k2.hash, storageId: k2.storageId }],
    });
    expect(rKeyed.status).toBe(200);

    const keyedBatches = await t.run(async (ctx) =>
      (await ctx.db.query("importBatches").collect()).filter((row) => row.batchKey === "long-run-1")
    );
    expect(keyedBatches).toHaveLength(1);
    expect(keyedBatches[0]?.added).toBe(2);
  });

  it("never lets a page batch interfere with uploaderBatch grouping", async () => {
    const { t, admin } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const u1 = await upload(t, "uploader-one");
    await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/u1.docx`, size: u1.size, mtime: 1000, hash: u1.hash, storageId: u1.storageId }],
    });

    vi.advanceTimersByTime(60_000);
    await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });

    vi.advanceTimersByTime(60_000);
    const u2 = await upload(t, "uploader-two");
    await postJson(t, "/ingestion/stage", {
      files: [{ path: `${HALDEN_FY}/u2.docx`, size: u2.size, mtime: 2000, hash: u2.hash, storageId: u2.storageId }],
    });

    const uploaderBatches = await t.run(async (ctx) =>
      (await ctx.db.query("importBatches").collect()).filter((b) => b.source === "uploader")
    );
    expect(uploaderBatches).toHaveLength(1);
    expect(uploaderBatches[0]?.added).toBe(2);
  });
});

describe("empty stage and skip calls", () => {
  it("creates no batch and leaves existing batch timestamps untouched on empty /ingestion/stage and /ingestion/skips", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const emptyUnkeyed = await postJson(t, "/ingestion/stage", { files: [] });
    expect(emptyUnkeyed.status).toBe(200);
    expect(await emptyUnkeyed.json()).toEqual({ results: [] });

    const emptyKeyed = await postJson(t, "/ingestion/stage", { batchKey: "never-created", files: [] });
    expect(emptyKeyed.status).toBe(200);
    expect(await emptyKeyed.json()).toEqual({ results: [] });

    const emptySkips = await postJson(t, "/ingestion/skips", { batchKey: "never-created", skips: [] });
    expect(emptySkips.status).toBe(200);
    expect(await emptySkips.json()).toEqual({ recorded: 0 });

    expect(await t.run((ctx) => ctx.db.query("importBatches").collect())).toHaveLength(0);

    // Now create one real keyed batch and verify an empty call later does not bump lastFileAt.
    const f1 = await upload(t, "real-file");
    await postJson(t, "/ingestion/stage", {
      batchKey: "real-run",
      files: [{ path: `${HALDEN_FY}/real.docx`, size: f1.size, mtime: 1000, hash: f1.hash, storageId: f1.storageId }],
    });
    const before = await t.run(async (ctx) =>
      (await ctx.db.query("importBatches").collect()).find((b) => b.batchKey === "real-run")!
    );

    vi.advanceTimersByTime(5 * 60_000);
    const laterEmpty = await postJson(t, "/ingestion/stage", { batchKey: "real-run", files: [] });
    expect(laterEmpty.status).toBe(200);
    const after = await t.run((ctx) => ctx.db.get(before._id));
    expect(after?.lastFileAt).toBe(before.lastFileAt);
    expect(after?.added).toBe(1);
  });

  it("handles empty stageImportFiles on an existing page batch without altering counts", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 1 });
    expect(await admin.mutation(api.ingestion.stageImportFiles, { batchId, files: [] })).toEqual([]);
    const batch = await t.run((ctx) => ctx.db.get(batchId));
    expect(batch).toMatchObject({ added: 0, alreadyHere: 1, toSend: 2 });
  });
});

describe("JSON body and text caps in convex/http.ts", () => {
  it("accepts an exact 2 MiB JSON body and refuses 2 MiB + 1 byte with 413 even when Content-Length is spoofed small", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const prefix = '{"count":1,"pad":"';
    const suffix = '"}';
    const exactBody = `${prefix}${"a".repeat(JSON_BODY_MAX_BYTES - prefix.length - suffix.length)}${suffix}`;
    expect(new TextEncoder().encode(exactBody).byteLength).toBe(JSON_BODY_MAX_BYTES);

    const okRes = await postJson(t, "/ingestion/upload-url", exactBody);
    expect(okRes.status).toBe(200);

    const overBody = `${prefix}${"a".repeat(JSON_BODY_MAX_BYTES - prefix.length - suffix.length + 1)}${suffix}`;
    expect(new TextEncoder().encode(overBody).byteLength).toBe(JSON_BODY_MAX_BYTES + 1);

    const overRes = await postJson(t, "/ingestion/upload-url", overBody, {
      Authorization: `Bearer ${KEY}`,
      "Content-Length": "16",
    });
    expect(overRes.status).toBe(413);
  });

  it("measures multi-byte UTF-8 JSON bodies in bytes rather than JS string length and refuses > 2 MiB with 413", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    // 700,000 3-byte characters = 2,100,000 UTF-8 bytes (> 2 MiB) even though .length is 700,020 (< 2,097,152).
    const utf8Over = `{"files":[],"pad":"${"漢".repeat(700_000)}"}`;
    expect(utf8Over.length).toBeLessThan(JSON_BODY_MAX_BYTES);
    expect(new TextEncoder().encode(utf8Over).byteLength).toBeGreaterThan(JSON_BODY_MAX_BYTES);

    const res = await postJson(t, "/ingestion/check", utf8Over);
    expect(res.status).toBe(413);
  });

  it("handles declared oversized, non-numeric, and negative Content-Length headers safely across all JSON routes", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const routes: Array<[string, Record<string, unknown>]> = [
      ["/ingestion/check", { files: [] }],
      ["/ingestion/upload-url", { count: 1 }],
      ["/ingestion/stage", { files: [] }],
      ["/ingestion/skips", { skips: [] }],
    ];

    for (const [route, payload] of routes) {
      const declaredTooBig = await postJson(t, route, payload, {
        Authorization: `Bearer ${KEY}`,
        "Content-Length": String(JSON_BODY_MAX_BYTES + 1),
      });
      expect(declaredTooBig.status, `${route} declared 413`).toBe(413);

      for (const weirdLen of ["not-a-number", "-50", "Infinity"]) {
        const res = await postJson(t, route, payload, {
          Authorization: `Bearer ${KEY}`,
          "Content-Length": weirdLen,
        });
        expect(res.status, `${route} header ${weirdLen}`).toBe(200);
      }
    }
  });

  it("enforces the exact 128 KiB JSON_TEXT_MAX_CHARS cap per field with 400 across check, stage, and skips", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const hash = await sha256Hex("cap-test");

    const exact = "x".repeat(JSON_TEXT_MAX_CHARS);
    const over = "x".repeat(JSON_TEXT_MAX_CHARS + 1);

    expect(
      (await postJson(t, "/ingestion/check", { files: [{ path: exact, size: 10, mtime: 1000 }] })).status
    ).toBe(200);
    expect(
      (await postJson(t, "/ingestion/check", { files: [{ path: over, size: 10, mtime: 1000 }] })).status
    ).toBe(400);
    expect(
      (await postJson(t, "/ingestion/check", { files: [{ path: `${HALDEN_FY}/a.docx`, size: 10, mtime: 1000, hash: over }] })).status
    ).toBe(400);

    expect(
      (
        await postJson(t, "/ingestion/stage", {
          files: [{ path: `${HALDEN_FY}/a.docx`, size: 10, mtime: 1000, hash, storageId: over }],
        })
      ).status
    ).toBe(400);

    expect(
      (
        await postJson(t, "/ingestion/skips", {
          skips: [{ path: `${HALDEN_FY}/a.png`, reason: "file_type", detail: exact }],
        })
      ).status
    ).toBe(200);
    expect(
      (
        await postJson(t, "/ingestion/skips", {
          skips: [{ path: `${HALDEN_FY}/a.png`, reason: "file_type", detail: over }],
        })
      ).status
    ).toBe(400);
  });
});

describe("pageItemKey and changed-after-approval interactions", () => {
  it("routes changed-after-approval bytes to the approved row on stageImportFiles (upload and bytes_known) while staging a third hash separately", async () => {
    const { t, admin } = await setup();
    const path = `${HALDEN_FY}/Submitted/PD.docx`;
    const key = `local:${path}`;

    const orig = await upload(t, "approved-v1");
    const changed = await upload(t, "changed-v2-after-approval");
    const otherRowBlob = await upload(t, "changed-v2-after-approval");
    const third = await upload(t, "brand-new-v3");

    const rowId = await t.run(async (ctx) => {
      // Another row already holds changed's bytes so bytes_known reuse can be tested too.
      await ctx.db.insert("ingestionItems", {
        driveItemId: `local:${CEDARLINE_FY}/copy.docx`,
        path: `${CEDARLINE_FY}/copy.docx`,
        name: "copy.docx",
        docKind: "supporting",
        size: otherRowBlob.size,
        lastModifiedAt: 1000,
        contentHash: otherRowBlob.hash,
        storageId: otherRowBlob.storageId,
        pairGroupKey: "cedarline systems::2025",
        status: "pending_review",
        updatedAt: Date.now(),
      });
      return await ctx.db.insert("ingestionItems", {
        driveItemId: key,
        path,
        name: "PD.docx",
        clientName: "Halden Foods",
        companyKey: "halden foods",
        fiscalYearLabel: "2025 - Jun 30",
        fiscalYear: 2025,
        fiscalYearEnd: Date.UTC(2025, 5, 30),
        fiscalYearEndAssumed: false,
        docKind: "pd",
        category: "final_pd",
        size: orig.size,
        lastModifiedAt: 2000,
        contentHash: orig.hash,
        storageId: orig.storageId,
        pairGroupKey: "halden foods::2025",
        status: "approved",
        changedAfterApprovalHash: changed.hash,
        changedAfterApprovalSize: changed.size,
        extractNote: "Content changed in OneDrive after approval",
        updatedAt: Date.now(),
      });
    });

    // 1. Page stages changed bytes with a fresh upload and a different context: already_here, no second row, ownUpload deleted, approved metadata intact.
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 3, alreadyHere: 0 });
    const res1 = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg(path, changed, {
          context: { companyName: "Northgate Labs", fiscalYearLabel: "2026 - Jul 31" },
        }),
      ],
    });
    expect(res1).toEqual([{ path, outcome: "already_here", itemId: rowId }]);
    expect(await stored(t, changed.storageId)).toBeNull();

    // 2. Page stages changed bytes with no storageId (bytes_known): already_here, does NOT delete otherRowBlob!
    const res2 = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, { hash: changed.hash, size: changed.size })],
    });
    expect(res2).toEqual([{ path, outcome: "already_here", itemId: rowId }]);
    expect(await stored(t, otherRowBlob.storageId)).not.toBeNull();

    // 3. Page stages a third distinct hash at the same path: gets its own hashed page key.
    const res3 = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, third)],
    });
    expect(res3[0]?.outcome).toBe("staged");
    expect(res3[0]?.itemId).not.toBe(rowId);

    const approvedRow = await t.run((ctx) => ctx.db.get(rowId));
    expect(approvedRow?.clientName).toBe("Halden Foods");
    expect(approvedRow?.fiscalYear).toBe(2025);
    expect(approvedRow?.changedAfterApprovalHash).toBe(changed.hash);
    expect(await rowAt(t, `${key}#${third.hash.slice(0, 12)}`)).not.toBeNull();
  });

  it("stops matching changedAfterApprovalTo once an approved row is deleted, and clears the flag when original bytes return", async () => {
    const { t, admin } = await setup();
    const path = `${HALDEN_FY}/Submitted/PD.docx`;
    const key = `local:${path}`;

    const orig = await upload(t, "orig-v1");
    const changed = await upload(t, "changed-v2");

    const rowId = await t.run((ctx) =>
      ctx.db.insert("ingestionItems", {
        driveItemId: key,
        path,
        name: "PD.docx",
        clientName: "Halden Foods",
        fiscalYearLabel: "2025 - Jun 30",
        fiscalYear: 2025,
        docKind: "pd",
        category: "final_pd",
        size: orig.size,
        lastModifiedAt: 5000,
        contentHash: orig.hash,
        storageId: orig.storageId,
        pairGroupKey: "halden foods::2025",
        status: "approved",
        changedAfterApprovalHash: changed.hash,
        changedAfterApprovalSize: changed.size,
        extractNote: "Changed after approval",
        updatedAt: Date.now(),
      })
    );

    // Uploader check matches uppercase hash and size+mtime while approved.
    const checkWhileApproved = await t.query(internal.ingestion.uploaderCheck, {
      files: [
        { path, size: 999, mtime: 999999, hash: changed.hash.toUpperCase() },
        { path, size: changed.size, mtime: 5500 },
      ],
    });
    expect(checkWhileApproved.map((r) => r.state)).toEqual(["here", "here"]);

    // Returning original bytes via stageImportFiles clears the changedAfterApproval flag.
    const batch1 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const origReupload = await upload(t, "orig-v1");
    const rOrig = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch1,
      files: [fileArg(path, origReupload)],
    });
    expect(rOrig).toEqual([{ path, outcome: "already_here", itemId: rowId }]);
    const cleared = await t.run((ctx) => ctx.db.get(rowId));
    expect(cleared?.changedAfterApprovalHash).toBeUndefined();
    expect(cleared?.extractNote).toBeUndefined();

    // Put flag back, then mark row deleted: changed bytes must now be treated as "new" and get their own row.
    await t.run((ctx) =>
      ctx.db.patch(rowId, {
        status: "deleted",
        changedAfterApprovalHash: changed.hash,
        changedAfterApprovalSize: changed.size,
      })
    );
    const hereAfterDelete = await admin.query(api.ingestion.importFilesHere, {
      files: [
        { path, hash: orig.hash, size: orig.size },
        { path, hash: changed.hash, size: changed.size },
      ],
    });
    expect(hereAfterDelete).toEqual([
      { path, state: "in_deleted", itemId: rowId },
      { path, state: "new" },
    ]);

    const batch2 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const rChanged = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch2,
      files: [fileArg(path, changed)],
    });
    expect(rChanged[0]?.outcome).toBe("staged");
    expect(rChanged[0]?.itemId).not.toBe(rowId);
  });
});

describe("storedPath when the page re-sends with empty or partial context, and trailing traversal paths", () => {
  it("preserves context-derived path and fiscal year when re-staging the same loose file with empty, category-only, or blank context", async () => {
    const { t, admin } = await setup();

    const first = await upload(t, "loose-memo-bytes");
    const batch1 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const staged = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch1,
      files: [
        fileArg("memo.docx", first, {
          context: { companyName: "Halden Foods", fiscalYearLabel: "2026 - Jul 31" },
        }),
      ],
    });
    expect(staged[0]?.outcome).toBe("staged");
    const itemId = staged[0]!.itemId!;

    const cases: Array<Record<string, string | undefined>> = [
      {},
      { category: "draft" },
      { companyName: "   ", fiscalYearLabel: "  " },
    ];
    for (const ctxObj of cases) {
      const batchN = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
      const reupload = await upload(t, "loose-memo-bytes");
      const res = await admin.mutation(api.ingestion.stageImportFiles, {
        batchId: batchN,
        files: [fileArg("memo.docx", reupload, { context: ctxObj as { companyName?: string; fiscalYearLabel?: string; category?: "draft" } })],
      });
      expect(res[0]?.outcome).toBe("already_here");

      const row = await t.run((ctx) => ctx.db.get(itemId));
      expect(row?.path, JSON.stringify(ctxObj)).toBe("Halden Foods/2026 - Jul 31/memo.docx");
      expect(row?.clientName, JSON.stringify(ctxObj)).toBe("Halden Foods");
      expect(row?.fiscalYear, JSON.stringify(ctxObj)).toBe(2026);
      expect(row?.fiscalYearLabel, JSON.stringify(ctxObj)).toBe("2026 - Jul 31");
    }
  });

  it("preserves context-derived company and fiscal year when retrying a failed loose file without context", async () => {
    const { t, admin } = await setup();

    const first = await upload(t, "retry-failed-loose");
    const batch1 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const staged = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch1,
      files: [
        fileArg("notes.docx", first, {
          context: { companyName: "Northgate Labs", fiscalYearLabel: "2026 - Jul 31" },
        }),
      ],
    });
    const itemId = staged[0]!.itemId!;

    await t.mutation(internal.ingestion.markItemFailed, {
      itemId,
      error: "Transient extract error",
    });

    const batch2 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const retry = await upload(t, "retry-failed-loose");
    const restaged = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch2,
      files: [fileArg("notes.docx", retry)],
    });
    expect(restaged).toEqual([{ path: "notes.docx", outcome: "staged", itemId }]);

    const row = await t.run((ctx) => ctx.db.get(itemId));
    expect(row?.status).toBe("fetched");
    expect(row?.path).toBe("Northgate Labs/2026 - Jul 31/notes.docx");
    expect(row?.clientName).toBe("Northgate Labs");
    expect(row?.fiscalYear).toBe(2026);
  });

  it("refuses paths ending in . or .. in stageImportFiles and /ingestion/stage even after a valid extension segment", async () => {
    const { t, admin } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const b1 = await upload(t, "trailing-dotdot-page");
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const pageRes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg(`${HALDEN_FY}/report.docx/..`, b1),
      ],
    });
    expect(pageRes).toEqual([{ path: `${HALDEN_FY}/report.docx/..`, outcome: "refused", reason: "path" }]);
    expect(await stored(t, b1.storageId)).toBeNull();

    const b2 = await upload(t, "trailing-dot-uploader");
    const httpRes = await postJson(t, "/ingestion/stage", {
      batchKey: "dot-test",
      files: [{ path: `${HALDEN_FY}/report.docx/.`, size: b2.size, mtime: 1000, hash: b2.hash, storageId: b2.storageId }],
    });
    expect(httpRes.status).toBe(200);
    expect(await httpRes.json()).toEqual({
      results: [{ path: `${HALDEN_FY}/report.docx/.`, outcome: "refused", reason: "path" }],
    });
    expect(await stored(t, b2.storageId)).toBeNull();
  });
});

describe("recordSkips delete-and-insert ordering and counts", () => {
  it("moves a file re-skipped in the same batch to newest-first without inflating batch.skipped", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });

    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId,
      skips: [{ path: `${HALDEN_FY}/first.png`, reason: "file_type", size: 100 }],
    });
    vi.advanceTimersByTime(1_000);
    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId,
      skips: [{ path: `${HALDEN_FY}/second.png`, reason: "file_type", size: 200 }],
    });

    const before = await admin.query(api.ingestion.importSkips, {
      batchId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(before.page.map((r) => r.name)).toEqual(["second.png", "first.png"]);

    // Re-skip first.png in the SAME batch with a new reason and size.
    vi.advanceTimersByTime(1_000);
    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId,
      skips: [{ path: `${HALDEN_FY}/first.png`, reason: "too_large", size: 99_000_000 }],
    });

    const after = await admin.query(api.ingestion.importSkips, {
      batchId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(after.page.map((r) => r.name)).toEqual(["first.png", "second.png"]);
    expect(after.page[0]).toMatchObject({ reason: "too_large", size: 99_000_000 });

    const batch = await t.run((ctx) => ctx.db.get(batchId));
    expect(batch?.skipped).toBe(2);
  });

  it("deduplicates repeated paths (including backslash variants) inside one recordSkips call with exact cross-batch counts", async () => {
    const { t, admin } = await setup();
    const batch1 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });
    const batch2 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });

    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId: batch1,
      skips: [{ path: `${HALDEN_FY}/dup.png`, reason: "file_type" }],
    });

    vi.advanceTimersByTime(1_000);
    const recorded = await admin.mutation(api.ingestion.recordImportSkips, {
      batchId: batch2,
      skips: [
        { path: `${HALDEN_FY}/dup.png`, reason: "unreadable" },
        { path: `Halden Foods\\2025 - Jun 30\\dup.png`, reason: "too_large" },
      ],
    });
    expect(recorded).toBe(2);

    const b1 = await t.run((ctx) => ctx.db.get(batch1));
    const b2 = await t.run((ctx) => ctx.db.get(batch2));
    expect(b1?.skipped).toBe(0);
    expect(b2?.skipped).toBe(1);

    const all = await admin.query(api.ingestion.importSkips, {
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(all.page).toHaveLength(1);
    expect(all.page[0]).toMatchObject({ batchId: batch2, reason: "too_large", path: `${HALDEN_FY}/dup.png` });
  });

  it("isolates page vs uploader skips for the same path and links in_deleted to the deleted row over a live sibling at the same path", async () => {
    const { t, admin } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const path = `${HALDEN_FY}/report.docx`;
    const hLive = await sha256Hex("live-version");
    const hDel = await sha256Hex("deleted-version");

    const deletedId = await t.run(async (ctx) => {
      await ctx.db.insert("ingestionItems", {
        driveItemId: `local:${path}`,
        path,
        name: "report.docx",
        docKind: "supporting",
        size: 12,
        lastModifiedAt: 1000,
        contentHash: hLive,
        pairGroupKey: "halden foods::2025",
        status: "pending_review",
        updatedAt: Date.now(),
      });
      return await ctx.db.insert("ingestionItems", {
        driveItemId: `local:${path}#${hDel.slice(0, 12)}`,
        path,
        name: "report.docx",
        docKind: "supporting",
        size: 15,
        lastModifiedAt: 2000,
        contentHash: hDel,
        pairGroupKey: "halden foods::2025",
        status: "deleted",
        updatedAt: Date.now(),
      });
    });

    const pageBatch = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });
    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId: pageBatch,
      skips: [{ path, reason: "in_deleted" }],
    });
    vi.advanceTimersByTime(1_000);
    const httpRes = await postJson(t, "/ingestion/skips", {
      batchKey: "skip-sep",
      skips: [{ path, reason: "in_deleted" }],
    });
    expect(httpRes.status).toBe(200);

    const rows = await admin.query(api.ingestion.importSkips, {
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(rows.page).toHaveLength(2);
    expect(rows.page.every((r) => r.itemId === deletedId)).toBe(true);
  });
});

describe("reapStuckReads failRead later and delayed pair recheck", () => {
  it("defers missing_transcript update when reaper fails a transcript, and direct markItemFailed defers it the same way", async () => {
    const { t } = await setup();
    const now = Date.now();
    const groupKey = "halden foods::2025";

    const { pdId, transcriptId } = await t.run(async (ctx) => {
      const pd = await ctx.db.insert("ingestionItems", {
        driveItemId: `local:${HALDEN_FY}/Submitted/PD.docx`,
        path: `${HALDEN_FY}/Submitted/PD.docx`,
        name: "PD.docx",
        clientName: "Halden Foods",
        companyKey: "halden foods",
        fiscalYearLabel: "2025 - Jun 30",
        fiscalYear: 2025,
        fiscalYearEnd: Date.UTC(2025, 5, 30),
        fiscalYearEndAssumed: false,
        docKind: "pd",
        category: "final_pd",
        size: 100,
        lastModifiedAt: 1000,
        contentHash: "a".repeat(64),
        pairGroupKey: groupKey,
        pairStatus: "paired",
        status: "pending_review",
        updatedAt: now,
      });
      const tr = await ctx.db.insert("ingestionItems", {
        driveItemId: `local:${HALDEN_FY}/Audio/call.vtt`,
        path: `${HALDEN_FY}/Audio/call.vtt`,
        name: "call.vtt",
        clientName: "Halden Foods",
        companyKey: "halden foods",
        fiscalYearLabel: "2025 - Jun 30",
        fiscalYear: 2025,
        fiscalYearEnd: Date.UTC(2025, 5, 30),
        fiscalYearEndAssumed: false,
        docKind: "transcript",
        category: "transcript",
        size: 100,
        lastModifiedAt: 1000,
        contentHash: "b".repeat(64),
        pairGroupKey: groupKey,
        pairStatus: "paired",
        status: "fetched",
        readRetriedAt: now - 30 * 60_000,
        updatedAt: now - 3 * 60 * 60_000,
      });
      return { pdId: pd, transcriptId: tr };
    });

    await t.mutation(internal.ingestion.reapStuckReads, {});

    // Reaper failed the transcript with pairing "later": PD still shows old "paired" until recheckPairGroups runs.
    const failedTranscript = await t.run((ctx) => ctx.db.get(transcriptId));
    expect(failedTranscript).toMatchObject({
      status: "failed",
      error: READING_STOPPED,
    });
    expect(failedTranscript?.pairStatus).toBeUndefined();
    expect((await t.run((ctx) => ctx.db.get(pdId)))?.pairStatus).toBe("paired");
    const waiting = await t.run((ctx) =>
      ctx.db
        .query("importPairRechecks")
        .withIndex("by_groupKey", (q) => q.eq("groupKey", groupKey))
        .collect()
    );
    expect(waiting).toHaveLength(1);

    // Run delayed pair recheck: PD now surfaces missing_transcript and waiting row is cleared.
    await t.mutation(internal.ingestion.recheckPairGroups, { groupKeys: [groupKey] });
    expect((await t.run((ctx) => ctx.db.get(pdId)))?.pairStatus).toBe("missing_transcript");
    expect(
      await t.run((ctx) =>
        ctx.db
          .query("importPairRechecks")
          .withIndex("by_groupKey", (q) => q.eq("groupKey", groupKey))
          .collect()
      )
    ).toHaveLength(0);

    // FR-4: a direct markItemFailed also leaves pairing to the delayed recheck.
    const secondGroup = "cedarline systems::2025";
    const { pd2Id, tr2Id } = await t.run(async (ctx) => {
      const pd = await ctx.db.insert("ingestionItems", {
        driveItemId: `local:${CEDARLINE_FY}/Submitted/PD.docx`,
        path: `${CEDARLINE_FY}/Submitted/PD.docx`,
        name: "PD.docx",
        clientName: "Cedarline Systems",
        companyKey: "cedarline systems",
        fiscalYearLabel: "2025 - Mar 31",
        fiscalYear: 2025,
        fiscalYearEnd: Date.UTC(2025, 2, 31),
        fiscalYearEndAssumed: false,
        docKind: "pd",
        category: "final_pd",
        size: 100,
        lastModifiedAt: 1000,
        contentHash: "c".repeat(64),
        pairGroupKey: secondGroup,
        pairStatus: "paired",
        status: "pending_review",
        updatedAt: now,
      });
      const tr = await ctx.db.insert("ingestionItems", {
        driveItemId: `local:${CEDARLINE_FY}/Audio/call.vtt`,
        path: `${CEDARLINE_FY}/Audio/call.vtt`,
        name: "call.vtt",
        clientName: "Cedarline Systems",
        companyKey: "cedarline systems",
        fiscalYearLabel: "2025 - Mar 31",
        fiscalYear: 2025,
        fiscalYearEnd: Date.UTC(2025, 2, 31),
        fiscalYearEndAssumed: false,
        docKind: "transcript",
        category: "transcript",
        size: 100,
        lastModifiedAt: 1000,
        contentHash: "d".repeat(64),
        pairGroupKey: secondGroup,
        pairStatus: "paired",
        status: "fetched",
        updatedAt: now,
      });
      return { pd2Id: pd, tr2Id: tr };
    });

    await t.mutation(internal.ingestion.markItemFailed, { itemId: tr2Id, error: "Corrupt VTT" });
    expect((await t.run((ctx) => ctx.db.get(tr2Id)))?.status).toBe("failed");
    expect((await t.run((ctx) => ctx.db.get(pd2Id)))?.pairStatus).toBe("paired");
    await t.mutation(internal.ingestion.recheckPairGroups, { groupKeys: [secondGroup] });
    expect((await t.run((ctx) => ctx.db.get(pd2Id)))?.pairStatus).toBe("missing_transcript");
  });

  it("does no inline group recompute for a burst of failed reads: one waiting recheck, one scheduled job, pairing settles after it", async () => {
    const { t } = await setup();
    const now = Date.now();
    const groupKey = "northgate labs::2026";
    const { pdId, transcriptIds } = await t.run(async (ctx) => {
      const pd = await ctx.db.insert("ingestionItems", {
        driveItemId: `local:${NORTHGATE_FY}/Submitted/PD.docx`,
        path: `${NORTHGATE_FY}/Submitted/PD.docx`,
        name: "PD.docx",
        clientName: "Northgate Labs",
        companyKey: "northgate labs",
        fiscalYearLabel: "2026 - Jul 31",
        fiscalYear: 2026,
        fiscalYearEnd: Date.UTC(2026, 6, 31),
        fiscalYearEndAssumed: false,
        docKind: "pd",
        category: "final_pd",
        size: 100,
        lastModifiedAt: 1000,
        contentHash: "e".repeat(64),
        pairGroupKey: groupKey,
        pairStatus: "paired",
        status: "pending_review",
        updatedAt: now,
      });
      const transcripts: Array<Id<"ingestionItems">> = [];
      for (let i = 0; i < 6; i++) {
        transcripts.push(
          await ctx.db.insert("ingestionItems", {
            driveItemId: `local:${NORTHGATE_FY}/Audio/call-${i}.vtt`,
            path: `${NORTHGATE_FY}/Audio/call-${i}.vtt`,
            name: `call-${i}.vtt`,
            clientName: "Northgate Labs",
            companyKey: "northgate labs",
            fiscalYearLabel: "2026 - Jul 31",
            fiscalYear: 2026,
            fiscalYearEnd: Date.UTC(2026, 6, 31),
            fiscalYearEndAssumed: false,
            docKind: "transcript",
            category: "transcript",
            size: 100,
            lastModifiedAt: 1000,
            contentHash: String(i).repeat(64),
            pairGroupKey: groupKey,
            pairStatus: "paired",
            status: "fetched",
            updatedAt: now,
          })
        );
      }
      return { pdId: pd, transcriptIds: transcripts };
    });

    for (const itemId of transcriptIds) {
      await t.mutation(internal.ingestion.markItemFailed, { itemId, error: "Corrupt VTT" });
      // Not recomputed inline: the PD keeps its old pairing until the recheck.
      expect((await t.run((ctx) => ctx.db.get(pdId)))?.pairStatus).toBe("paired");
    }
    const waiting = await t.run((ctx) =>
      ctx.db
        .query("importPairRechecks")
        .withIndex("by_groupKey", (q) => q.eq("groupKey", groupKey))
        .collect()
    );
    expect(waiting).toHaveLength(1);
    const jobs = await t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect()).filter((job) =>
        job.name.includes("recheckPairGroups")
      )
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.args[0]).toEqual({ groupKeys: [groupKey] });

    await t.mutation(internal.ingestion.recheckPairGroups, { groupKeys: [groupKey] });
    expect((await t.run((ctx) => ctx.db.get(pdId)))?.pairStatus).toBe("missing_transcript");
  });

  it("coalesces multiple reaper-failed files in the same pair group into one importPairRechecks row and settles sharded batch counts", async () => {
    const { t, admin } = await setup();
    const now = Date.now();
    const groupKey = "northgate labs::2026";
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 5, alreadyHere: 0 });

    await t.run(async (ctx) => {
      await ctx.db.patch(batchId, { added: 5 });
      for (let i = 0; i < 5; i++) {
        await ctx.db.insert("ingestionItems", {
          driveItemId: `local:${NORTHGATE_FY}/Submitted/PD-${i}.docx`,
          path: `${NORTHGATE_FY}/Submitted/PD-${i}.docx`,
          name: `PD-${i}.docx`,
          clientName: "Northgate Labs",
          companyKey: "northgate labs",
          fiscalYearLabel: "2026 - Jul 31",
          fiscalYear: 2026,
          fiscalYearEnd: Date.UTC(2026, 6, 31),
          fiscalYearEndAssumed: false,
          docKind: "pd",
          category: "final_pd",
          size: 100,
          lastModifiedAt: 1000,
          contentHash: String(i).repeat(64),
          pairGroupKey: groupKey,
          status: "fetched",
          batchId,
          batchReadPending: true,
          readRetriedAt: now - 30 * 60_000,
          updatedAt: now - 3 * 60 * 60_000,
        });
      }
    });

    await t.mutation(internal.ingestion.reapStuckReads, {});

    const waiting = await t.run((ctx) =>
      ctx.db
        .query("importPairRechecks")
        .withIndex("by_groupKey", (q) => q.eq("groupKey", groupKey))
        .collect()
    );
    expect(waiting).toHaveLength(1);

    const shards = await t.run((ctx) =>
      ctx.db
        .query("importBatchReadCounts")
        .withIndex("by_batchId_and_shard", (q) => q.eq("batchId", batchId))
        .collect()
    );
    const totalRead = shards.reduce((sum, s) => sum + s.read, 0);
    const totalCouldNotRead = shards.reduce((sum, s) => sum + s.couldNotRead, 0);
    expect(totalRead).toBe(5);
    expect(totalCouldNotRead).toBe(5);
  });

  it("resets readRetriedAt when a reaper-failed row is re-staged so it gets a fresh retry budget", async () => {
    const { t, admin } = await setup();
    const now = Date.now();
    const path = `${HALDEN_FY}/Drafts/plan.docx`;
    const bytes = await upload(t, "reaper-reset-bytes");

    const itemId = await t.run((ctx) =>
      ctx.db.insert("ingestionItems", {
        driveItemId: `local:${path}`,
        path,
        name: "plan.docx",
        clientName: "Halden Foods",
        fiscalYearLabel: "2025 - Jun 30",
        fiscalYear: 2025,
        docKind: "supporting",
        category: "draft",
        size: bytes.size,
        lastModifiedAt: 1000,
        contentHash: bytes.hash,
        storageId: bytes.storageId,
        pairGroupKey: "halden foods::2025",
        status: "fetched",
        readRetriedAt: now - 30 * 60_000,
        updatedAt: now - 3 * 60 * 60_000,
      })
    );

    await t.mutation(internal.ingestion.reapStuckReads, {});
    const failedItem = await t.run((ctx) => ctx.db.get(itemId));
    expect(failedItem).toMatchObject({
      status: "failed",
      error: READING_STOPPED,
    });
    expect(failedItem?.readRetriedAt).toBeUndefined();

    // Re-stage the failed file (reusing its stored bytes): status returns to fetched with fresh retry budget.
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const res = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, { hash: bytes.hash, size: bytes.size })],
    });
    expect(res).toEqual([{ path, outcome: "staged", itemId }]);
    const restaged = await t.run((ctx) => ctx.db.get(itemId));
    expect(restaged?.status).toBe("fetched");
    expect(restaged?.readRetriedAt).toBeUndefined();
  });
});

describe("rowHoldingUpload for retried stage calls", () => {
  it("recognizes retried stage calls on second-hash page keys, context-staged loose files, uppercase hashes, and backslash uploader paths without double-counting", async () => {
    const { t, admin } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    // 1. Page loose file with context + a second distinct file at the same path (hashed key).
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const f1 = await upload(t, "loose-copy-1");
    const f2 = await upload(t, "loose-copy-2");

    const firstStage = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg("notes.docx", f1, { context: { companyName: "Halden Foods", fiscalYearLabel: "2026 - Jul 31" } }),
        fileArg("notes.docx", f2, { context: { companyName: "Cedarline Systems", fiscalYearLabel: "2025 - Mar 31" } }),
      ],
    });
    expect(firstStage.map((r) => r.outcome)).toEqual(["staged", "staged"]);
    const [id1, id2] = firstStage.map((r) => r.itemId!);

    // Retry both with uppercase hashes: already_here, blobs kept, batch counts unchanged.
    const retryStage = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg("notes.docx", { ...f1, hash: f1.hash.toUpperCase() }),
        fileArg("notes.docx", { ...f2, hash: f2.hash.toUpperCase() }),
      ],
    });
    expect(retryStage).toEqual([
      { path: "notes.docx", outcome: "already_here", itemId: id1 },
      { path: "notes.docx", outcome: "already_here", itemId: id2 },
    ]);
    expect(await stored(t, f1.storageId)).not.toBeNull();
    expect(await stored(t, f2.storageId)).not.toBeNull();
    expect(await t.run((ctx) => ctx.db.get(batchId))).toMatchObject({ added: 2, alreadyHere: 0 });

    // 2. Uploader retry with Windows backslashes after lost reply: outcome "unchanged", not double-counted.
    const u1 = await upload(t, "uploader-retry-win");
    const winPath = "Northgate Labs\\2026 - Jul 31\\Submitted\\PD.docx";
    const uFirst = await postJson(t, "/ingestion/stage", {
      batchKey: "retry-win-run",
      files: [{ path: winPath, size: u1.size, mtime: 1000, hash: u1.hash, storageId: u1.storageId }],
    });
    expect(await uFirst.json()).toEqual({ results: [{ path: winPath, outcome: "staged" }] });

    const uRetry = await postJson(t, "/ingestion/stage", {
      batchKey: "retry-win-run",
      files: [{ path: winPath, size: u1.size, mtime: 1000, hash: u1.hash.toUpperCase(), storageId: u1.storageId }],
    });
    expect(await uRetry.json()).toEqual({ results: [{ path: winPath, outcome: "unchanged" }] });
    expect(await stored(t, u1.storageId)).not.toBeNull();

    const uBatch = await t.run(async (ctx) =>
      (await ctx.db.query("importBatches").collect()).find((b) => b.batchKey === "retry-win-run")!
    );
    expect(uBatch).toMatchObject({ added: 1, alreadyHere: 0 });
  });

  it("returns in_deleted on retry if the row was deleted or rejected in the meantime, and refuses in_use for mismatched paths or replaced uploads", async () => {
    const { t, admin } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);

    const pathA = `${HALDEN_FY}/Submitted/PD-A.docx`;
    const pathB = `${HALDEN_FY}/Submitted/PD-B.docx`;
    const fA = await upload(t, "shared-bytes-A");

    const r1 = await postJson(t, "/ingestion/stage", {
      batchKey: "in-use-run",
      files: [{ path: pathA, size: fA.size, mtime: 1000, hash: fA.hash, storageId: fA.storageId }],
    });
    expect(await r1.json()).toEqual({ results: [{ path: pathA, outcome: "staged" }] });

    // Different path trying to pass pathA's storageId: refused "in_use", blob preserved.
    const rWrongPath = await postJson(t, "/ingestion/stage", {
      batchKey: "in-use-run",
      files: [{ path: pathB, size: fA.size, mtime: 1000, hash: fA.hash, storageId: fA.storageId }],
    });
    expect(await rWrongPath.json()).toEqual({ results: [{ path: pathB, outcome: "refused", reason: "in_use" }] });
    expect(await stored(t, fA.storageId)).not.toBeNull();

    // Mark pathA deleted: retried stage call returns "in_deleted" and keeps blob for Put back.
    const rowA = (await rowAt(t, `local:${pathA}`))!;
    await t.run((ctx) => ctx.db.patch(rowA._id, { status: "deleted" }));

    const rDeletedRetry = await postJson(t, "/ingestion/stage", {
      batchKey: "in-use-run",
      files: [{ path: pathA, size: fA.size, mtime: 1000, hash: fA.hash, storageId: fA.storageId }],
    });
    expect(await rDeletedRetry.json()).toEqual({ results: [{ path: pathA, outcome: "in_deleted" }] });
    expect(await stored(t, fA.storageId)).not.toBeNull();

    // Reuse fA's bytes at pathB (bytes_known), then overwrite pathA with new bytes fA2:
    // fA.storageId stays alive because pathB holds it, and a stale retry for pathA with fA.storageId gets "in_use".
    const rReuseB = await postJson(t, "/ingestion/stage", {
      batchKey: "in-use-run",
      files: [{ path: pathB, size: fA.size, mtime: 1000, hash: fA.hash }],
    });
    expect(await rReuseB.json()).toEqual({ results: [{ path: pathB, outcome: "staged" }] });

    await t.run((ctx) => ctx.db.patch(rowA._id, { status: "pending_review" }));
    const fA2 = await upload(t, "replaced-bytes-A2");
    const rOverwrite = await postJson(t, "/ingestion/stage", {
      batchKey: "in-use-run",
      files: [{ path: pathA, size: fA2.size, mtime: 2000, hash: fA2.hash, storageId: fA2.storageId }],
    });
    expect(await rOverwrite.json()).toEqual({ results: [{ path: pathA, outcome: "staged" }] });
    expect(await stored(t, fA.storageId)).not.toBeNull();

    const rStaleRetry = await postJson(t, "/ingestion/stage", {
      batchKey: "in-use-run",
      files: [{ path: pathA, size: fA.size, mtime: 1000, hash: fA.hash, storageId: fA.storageId }],
    });
    expect(await rStaleRetry.json()).toEqual({ results: [{ path: pathA, outcome: "refused", reason: "in_use" }] });
    expect(await stored(t, fA.storageId)).not.toBeNull();

    // Also verify page duplicate identical entry within a single stageImportFiles call.
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const dup = await upload(t, "same-call-dup");
    const dupPath = `${CEDARLINE_FY}/dup.docx`;
    const dupRes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(dupPath, dup), fileArg(dupPath, dup)],
    });
    expect(dupRes[0]?.outcome).toBe("staged");
    expect(dupRes[1]).toEqual({ path: dupPath, outcome: "already_here", itemId: dupRes[0]!.itemId });
    expect(await t.run((ctx) => ctx.db.get(batchId))).toMatchObject({ added: 1, alreadyHere: 0 });
  });

  it("refuses missing after FRESH_UPLOAD_MS even if the row still holds the upload, and refuses in_use when another user claimed an unreferenced blob", async () => {
    const { t, admin, admin2Id } = await setup();

    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const f1 = await upload(t, "stale-retry-blob");
    const path = `${HALDEN_FY}/stale.docx`;

    const first = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, f1)],
    });
    expect(first[0]?.outcome).toBe("staged");

    // Advance past FRESH_UPLOAD_MS (1 hour): freshness check refuses "missing" before rowHoldingUpload.
    vi.advanceTimersByTime(FRESH_UPLOAD_MS + 1);
    const lateRetry = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, f1)],
    });
    expect(lateRetry).toEqual([{ path, outcome: "refused", reason: "missing" }]);
    expect(await stored(t, f1.storageId)).not.toBeNull();

    // Unreferenced blob claimed by another admin: refused "in_use", not deleted.
    const f2 = await upload(t, "other-admin-claim");
    await t.run((ctx) =>
      ctx.db.insert("uploadClaims", {
        storageId: f2.storageId,
        userId: admin2Id,
        claimedAt: Date.now(),
      })
    );
    const batch2 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    // Ensure blob creationTime >= batch2.startedAt by uploading after batch2 or patching startedAt.
    await t.run((ctx) => ctx.db.patch(batch2, { startedAt: Date.now() - 1000 }));
    const claimedRes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch2,
      files: [fileArg(`${HALDEN_FY}/claimed.docx`, f2)],
    });
    expect(claimedRes).toEqual([{ path: `${HALDEN_FY}/claimed.docx`, outcome: "refused", reason: "in_use" }]);
    expect(await stored(t, f2.storageId)).not.toBeNull();
  });
});
