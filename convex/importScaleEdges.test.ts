/// <reference types="vite/client" />
// Edge-case tests for the Import page Convex functions in convex/ingestion.ts:
// importFilesHere, generateImportUploadUrls, stageImportFiles,
// recordImportSkips, importSkips, finishImportBatch, reapStuckReads,
// schedulePairRecheck / recheckPairGroups, and sharded batch read counts.
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import { MAX_FILE_BYTES, MAX_LARGE_FILE_BYTES } from "./lib/ingestionClassify";
import { FRESH_UPLOAD_MS } from "./lib/storage";
import { READING_STOPPED } from "./ingestion";

const modules = import.meta.glob("./**/*.ts");
type T = ReturnType<typeof convexTest<typeof schema.tables>>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const HALDEN_FY = "Halden Foods/2025 - Jun 30";
const CEDARLINE_FY = "Cedarline Systems/2025 - Mar 31";
const NORTHGATE_FY = "Northgate Labs/2026 - Jul 31";

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const admin1Id = await ctx.db.insert("users", {
      authId: "edge-admin-1",
      role: "admin",
      firstName: "Dana",
      lastName: "Whitlock",
    });
    const admin2Id = await ctx.db.insert("users", {
      authId: "edge-admin-2",
      role: "admin",
      firstName: "Morgan",
      lastName: "Kerr",
    });
    const writerId = await ctx.db.insert("users", {
      authId: "edge-writer",
      role: "writer",
      firstName: "Sam",
      lastName: "Okafor",
    });
    return { admin1Id, admin2Id, writerId };
  });
  return {
    t,
    ...ids,
    admin: t.withIdentity({ subject: "edge-admin-1" }),
    admin2: t.withIdentity({ subject: "edge-admin-2" }),
    writer: t.withIdentity({ subject: "edge-writer" }),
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
    ...(extra.context ? { context: extra.context } : {}),
  };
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

describe("argument limits across page functions", () => {
  it("enforces importFilesHere bounds of 0, 1, 500, and rejects 501", async () => {
    const { admin } = await setup();
    const hash = await sha256Hex("limit check");

    expect(await admin.query(api.ingestion.importFilesHere, { files: [] })).toEqual([]);
    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [{ path: `${HALDEN_FY}/a.docx`, hash, size: 11 }],
      })
    ).toEqual([{ path: `${HALDEN_FY}/a.docx`, state: "new" }]);

    const exact500 = Array.from({ length: 500 }, (_, i) => ({
      path: `${HALDEN_FY}/f-${i}.docx`,
      hash,
      size: 11,
    }));
    const res500 = await admin.query(api.ingestion.importFilesHere, { files: exact500 });
    expect(res500).toHaveLength(500);
    expect(res500.every((r) => r.state === "new")).toBe(true);

    const over501 = [...exact500, { path: `${HALDEN_FY}/f-500.docx`, hash, size: 11 }];
    await expect(admin.query(api.ingestion.importFilesHere, { files: over501 })).rejects.toThrow(
      /at most 500/
    );
  });

  it("enforces generateImportUploadUrls bounds of 1 to 25 and whole integers only", async () => {
    const { admin } = await setup();

    expect(await admin.mutation(api.ingestion.generateImportUploadUrls, { count: 1 })).toHaveLength(1);
    expect(await admin.mutation(api.ingestion.generateImportUploadUrls, { count: 25 })).toHaveLength(25);

    for (const bad of [0, -1, 26, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        admin.mutation(api.ingestion.generateImportUploadUrls, { count: bad })
      ).rejects.toThrow(/1 to 25/);
    }
  });

  it("enforces stageImportFiles bounds of 0, 1, 50, and rejects 51", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 51, alreadyHere: 0 });

    expect(await admin.mutation(api.ingestion.stageImportFiles, { batchId, files: [] })).toEqual([]);

    const one = await upload(t, "single stage item");
    const res1 = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(`${HALDEN_FY}/one.docx`, one)],
    });
    expect(res1).toHaveLength(1);
    expect(res1[0].outcome).toBe("staged");

    const fiftyUploads = await Promise.all(
      Array.from({ length: 50 }, (_, i) => upload(t, `batch item ${i}`))
    );
    const res50 = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: fiftyUploads.map((b, i) => fileArg(`${HALDEN_FY}/batch-${i}.docx`, b)),
    });
    expect(res50).toHaveLength(50);
    expect(res50.every((r) => r.outcome === "staged")).toBe(true);

    const hash = await sha256Hex("over limit");
    const over51 = Array.from({ length: 51 }, (_, i) =>
      fileArg(`${HALDEN_FY}/over-${i}.docx`, { hash, size: 10 })
    );
    await expect(
      admin.mutation(api.ingestion.stageImportFiles, { batchId, files: over51 })
    ).rejects.toThrow(/at most 50/);
  });

  it("enforces recordImportSkips bounds of 0, 1, 200, and rejects 201", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });

    expect(await admin.mutation(api.ingestion.recordImportSkips, { batchId, skips: [] })).toBe(0);
    expect((await t.run((ctx) => ctx.db.get(batchId)))!.skipped).toBeUndefined();

    expect(
      await admin.mutation(api.ingestion.recordImportSkips, {
        batchId,
        skips: [{ path: `${HALDEN_FY}/single.dwg`, reason: "file_type" }],
      })
    ).toBe(1);

    const batch200 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });
    const exact200 = Array.from({ length: 200 }, (_, i) => ({
      path: `${CEDARLINE_FY}/skip-${i}.dwg`,
      reason: "file_type" as const,
    }));
    expect(await admin.mutation(api.ingestion.recordImportSkips, { batchId: batch200, skips: exact200 })).toBe(200);
    expect((await t.run((ctx) => ctx.db.get(batch200)))!.skipped).toBe(200);

    await expect(
      admin.mutation(api.ingestion.recordImportSkips, {
        batchId: batch200,
        skips: [...exact200, { path: `${CEDARLINE_FY}/skip-200.dwg`, reason: "file_type" }],
      })
    ).rejects.toThrow(/at most 200/);
  });
});

describe("duplicate paths, same bytes across paths, and different bytes at one path", () => {
  it("handles duplicate paths inside one importFilesHere and one stageImportFiles call", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 4, alreadyHere: 0 });
    const path = `${HALDEN_FY}/Drafts/notes.docx`;
    const copy1 = await upload(t, "duplicate body");
    const copy2 = await upload(t, "duplicate body");
    const different = await upload(t, "different body at same path");

    // Duplicate entries in one importFilesHere call preserve input order and length.
    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [
          { path, hash: copy1.hash, size: copy1.size },
          { path, hash: copy1.hash, size: copy1.size },
          { path, hash: different.hash, size: different.size },
        ],
      })
    ).toEqual([
      { path, state: "new" },
      { path, state: "new" },
      { path, state: "new" },
    ]);

    // Same path + same bytes twice in one stageImportFiles call: first stages, second is already_here
    // and its redundant upload is deleted. Same path + different bytes gets its own hash-suffixed key.
    const outcomes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg(path, copy1),
        fileArg(path, copy2),
        fileArg(path, different),
      ],
    });
    expect(outcomes[0]).toMatchObject({ path, outcome: "staged" });
    expect(outcomes[1]).toEqual({ path, outcome: "already_here", itemId: outcomes[0].itemId });
    expect(outcomes[2]).toMatchObject({ path, outcome: "staged" });
    expect(outcomes[2].itemId).not.toBe(outcomes[0].itemId);

    expect(await stored(t, copy1.storageId)).not.toBeNull();
    expect(await stored(t, copy2.storageId)).toBeNull();
    expect(await stored(t, different.storageId)).not.toBeNull();

    const secondRow = (await t.run((ctx) => ctx.db.get(outcomes[2].itemId!)))!;
    expect(secondRow.driveItemId).toBe(`local:${path}#${different.hash.slice(0, 12)}`);

    const batch = (await t.run((ctx) => ctx.db.get(batchId)))!;
    expect(batch).toMatchObject({ added: 2, alreadyHere: 1 });
  });

  it("reuses stored bytes across two paths without copying and distinguishes them by path", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const bytes = await upload(t, "shared spreadsheet content");
    const pathA = `${HALDEN_FY}/Drafts/budget.xlsx`;
    const pathB = `${CEDARLINE_FY}/Archive/budget.xlsx`;

    const [first] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(pathA, bytes)],
    });
    expect(first.outcome).toBe("staged");

    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [
          { path: pathA, hash: bytes.hash.toUpperCase(), size: bytes.size },
          { path: pathB, hash: bytes.hash, size: bytes.size },
          { path: pathB, hash: bytes.hash, size: bytes.size + 5 },
        ],
      })
    ).toEqual([
      { path: pathA, state: "here", itemId: first.itemId },
      { path: pathB, state: "bytes_known" },
      { path: pathB, state: "new" },
    ]);

    const [second] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(pathB, { hash: bytes.hash.toUpperCase(), size: bytes.size })],
    });
    expect(second.outcome).toBe("staged");
    expect(second.itemId).not.toBe(first.itemId);
    expect((await rowAt(t, `local:${pathB}`))!.storageId).toBe(bytes.storageId);

    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [
          { path: pathA, hash: bytes.hash, size: bytes.size },
          { path: pathB, hash: bytes.hash, size: bytes.size },
        ],
      })
    ).toEqual([
      { path: pathA, state: "here", itemId: first.itemId },
      { path: pathB, state: "here", itemId: second.itemId },
    ]);
  });

  it("supports a different file at the same path even when the plain key is deleted, and uses full-hash fallback on 12-char collision", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 3, alreadyHere: 0 });
    const path = `${HALDEN_FY}/Drafts/report.docx`;
    const v1 = await upload(t, "version one");
    const v2 = await upload(t, "version two");

    const [first] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, v1)],
    });
    await t.mutation(internal.ingestion.markItemProcessed, {
      itemId: first.itemId!,
      storageId: v1.storageId,
      text: "version one",
    });
    await admin.mutation(api.ingestion.removeItems, { ids: [first.itemId!] });

    // v1 is in_deleted, while v2 at the same path is new and gets its own row.
    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [
          { path, hash: v1.hash, size: v1.size },
          { path, hash: v2.hash, size: v2.size },
        ],
      })
    ).toEqual([
      { path, state: "in_deleted", itemId: first.itemId },
      { path, state: "new" },
    ]);

    const [second] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, v2)],
    });
    expect(second.outcome).toBe("staged");
    expect((await t.run((ctx) => ctx.db.get(first.itemId!)))!.status).toBe("deleted");
    expect((await t.run((ctx) => ctx.db.get(second.itemId!)))!.driveItemId).toBe(
      `local:${path}#${v2.hash.slice(0, 12)}`
    );

    // Simulate a 12-char hash prefix collision: plain and #12 keys held by other hashes -> falls back to full 64-char hash key.
    const v3 = await upload(t, "version three");
    await t.run(async (ctx) => {
      await ctx.db.insert("ingestionItems", {
        driveItemId: `local:${path}#${v3.hash.slice(0, 12)}`,
        path,
        name: "report.docx",
        docKind: "supporting",
        size: 10,
        lastModifiedAt: 1,
        contentHash: "a".repeat(64),
        pairGroupKey: "halden foods::2025",
        status: "pending_review",
        updatedAt: Date.now(),
      });
    });
    const [third] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, v3)],
    });
    expect(third.outcome).toBe("staged");
    expect((await t.run((ctx) => ctx.db.get(third.itemId!)))!.driveItemId).toBe(
      `local:${path}#${v3.hash}`
    );
    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [{ path, hash: v3.hash, size: v3.size }],
      })
    ).toEqual([{ path, state: "here", itemId: third.itemId }]);
  });
});

describe("approved files: changed after approval and reverted bytes", () => {
  it("drops changed-after-approval markers when stageImportFiles receives the approved bytes again", async () => {
    const { t, admin } = await setup();
    const path = `${CEDARLINE_FY}/Drafts/final.docx`;
    const v1 = await upload(t, "approved bytes v1");
    const batch1 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const [staged] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch1,
      files: [fileArg(path, v1, { lastModifiedAt: 1000 })],
    });
    await t.run((ctx) => ctx.db.patch(staged.itemId!, { status: "approved" }));

    // Uploader sees edited bytes v2 and flags changedAfterApproval*.
    const v2 = await upload(t, "edited bytes v2");
    await t.mutation(internal.ingestion.stageUploaderFiles, {
      batchKey: "run-edit",
      files: [{ path, size: v2.size, mtime: 2000, hash: v2.hash, storageId: v2.storageId }],
    });
    expect((await rowAt(t, `local:${path}`))!).toMatchObject({
      status: "approved",
      changedAfterApprovalHash: v2.hash,
      changedAfterApprovalSize: v2.size,
    });

    // File reverts back to v1 and is staged from the page.
    vi.advanceTimersByTime(1000);
    const batch2 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const reverted = await upload(t, "approved bytes v1");
    const [outcome] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch2,
      files: [fileArg(path, reverted, { lastModifiedAt: 3000 })],
    });
    expect(outcome).toEqual({ path, outcome: "already_here", itemId: staged.itemId });
    expect(await stored(t, reverted.storageId)).toBeNull();

    const row = (await rowAt(t, `local:${path}`))!;
    expect(row).toMatchObject({ status: "approved", contentHash: v1.hash, lastModifiedAt: 3000 });
    expect(row.changedAfterApprovalHash).toBeUndefined();
    expect(row.changedAfterApprovalSize).toBeUndefined();
    expect(row.extractNote).toBeUndefined();
  });

  it("treats changed-after-approval bytes as already_here in stageImportFiles just like importFilesHere does", async () => {
    const { t, admin } = await setup();
    const path = `${CEDARLINE_FY}/Drafts/approved-changed.docx`;
    const v1 = await upload(t, "approved bytes");
    const batch1 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const [staged] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch1,
      files: [fileArg(path, v1, { lastModifiedAt: 1000 })],
    });
    await t.run((ctx) => ctx.db.patch(staged.itemId!, { status: "approved" }));

    const v2Upload = await upload(t, "edited after approval");
    await t.mutation(internal.ingestion.stageUploaderFiles, {
      batchKey: "run-flag",
      files: [{ path, size: v2Upload.size, mtime: 2000, hash: v2Upload.hash, storageId: v2Upload.storageId }],
    });

    // importFilesHere says these changed bytes are already "here" on the approved row.
    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [{ path, hash: v2Upload.hash, size: v2Upload.size }],
      })
    ).toEqual([{ path, state: "here", itemId: staged.itemId }]);

    // Staging those exact bytes via stageImportFiles must agree (already_here, no duplicate row).
    vi.advanceTimersByTime(1000);
    const batch2 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const pageV2 = await upload(t, "edited after approval");
    const [outcome] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch2,
      files: [fileArg(path, pageV2, { lastModifiedAt: 2000 })],
    });
    expect(outcome).toEqual({ path, outcome: "already_here", itemId: staged.itemId });
    expect(await stored(t, pageV2.storageId)).toBeNull();
    const allRows = await t.run((ctx) => ctx.db.query("ingestionItems").collect());
    expect(allRows).toHaveLength(1);
  });
});

describe("deleted and rejected rows (in_deleted) and Put back", () => {
  it("reports rejected rows as in_deleted, refuses silent re-stage, and puts them back to review or reading", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const pathRead = `${HALDEN_FY}/Drafts/read.docx`;
    const pathUnread = `${HALDEN_FY}/Drafts/unread.docx`;
    const bRead = await upload(t, "read file bytes");
    const bUnread = await upload(t, "unread file bytes");

    const [r1, r2] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(pathRead, bRead), fileArg(pathUnread, bUnread)],
    });
    await t.mutation(internal.ingestion.markItemProcessed, {
      itemId: r1.itemId!,
      storageId: bRead.storageId,
      text: "extracted text",
    });
    await admin.mutation(api.ingestion.rejectItem, { itemId: r1.itemId!, note: "wrong year" });
    await admin.mutation(api.ingestion.rejectItem, { itemId: r2.itemId!, note: "rejected while reading" });

    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [
          { path: pathRead, hash: bRead.hash, size: bRead.size },
          { path: pathUnread, hash: bUnread.hash, size: bUnread.size },
        ],
      })
    ).toEqual([
      { path: pathRead, state: "in_deleted", itemId: r1.itemId },
      { path: pathUnread, state: "in_deleted", itemId: r2.itemId },
    ]);

    // Re-staging with a fresh upload returns in_deleted and deletes the new blob;
    // re-staging with no storageId returns in_deleted and preserves the existing blob.
    const freshDup = await upload(t, "read file bytes");
    const reStage = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg(pathRead, freshDup),
        fileArg(pathUnread, { hash: bUnread.hash, size: bUnread.size }),
      ],
    });
    expect(reStage).toEqual([
      { path: pathRead, outcome: "in_deleted", itemId: r1.itemId },
      { path: pathUnread, outcome: "in_deleted", itemId: r2.itemId },
    ]);
    expect(await stored(t, freshDup.storageId)).toBeNull();
    expect(await stored(t, bUnread.storageId)).not.toBeNull();

    // Put back restores r1 to pending_review and r2 to fetched (scheduling extraction).
    const restored = await admin.mutation(api.ingestion.restoreItems, {
      ids: [r1.itemId!, r2.itemId!],
    });
    expect(restored.changed).toBe(2);
    expect((await t.run((ctx) => ctx.db.get(r1.itemId!)))!.status).toBe("pending_review");
    const r2After = (await t.run((ctx) => ctx.db.get(r2.itemId!)))!;
    expect(r2After.status).toBe("fetched");
    expect(r2After.readJobId).toBeDefined();

    // After Put back, importFilesHere reports both as here.
    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [
          { path: pathRead, hash: bRead.hash, size: bRead.size },
          { path: pathUnread, hash: bUnread.hash, size: bUnread.size },
        ],
      })
    ).toEqual([
      { path: pathRead, state: "here", itemId: r1.itemId },
      { path: pathUnread, state: "here", itemId: r2.itemId },
    ]);
  });

  it("allows reusing bytes from a deleted row at a different path while keeping the deleted path in_deleted", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const bytes = await upload(t, "deleted elsewhere bytes");
    const pathOld = `${HALDEN_FY}/Drafts/old.docx`;
    const pathNew = `${HALDEN_FY}/Archive/moved.docx`;

    const [first] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(pathOld, bytes)],
    });
    await t.mutation(internal.ingestion.markItemProcessed, {
      itemId: first.itemId!,
      storageId: bytes.storageId,
      text: "body",
    });
    await admin.mutation(api.ingestion.removeItems, { ids: [first.itemId!] });

    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [
          { path: pathOld, hash: bytes.hash, size: bytes.size },
          { path: pathNew, hash: bytes.hash, size: bytes.size },
        ],
      })
    ).toEqual([
      { path: pathOld, state: "in_deleted", itemId: first.itemId },
      { path: pathNew, state: "bytes_known" },
    ]);

    const [reused] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(pathNew, { hash: bytes.hash, size: bytes.size })],
    });
    expect(reused.outcome).toBe("staged");
    expect((await rowAt(t, `local:${pathNew}`))!.storageId).toBe(bytes.storageId);
    expect((await rowAt(t, `local:${pathOld}`))!.status).toBe("deleted");
  });

  it("blocks Put back for a OneDrive-removed row while still reporting it as in_deleted", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const path = `${HALDEN_FY}/Drafts/gone.docx`;
    const bytes = await upload(t, "removed in onedrive");
    const [staged] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, bytes)],
    });
    await t.mutation(internal.ingestion.markDriveItemRemoved, { driveItemId: `local:${path}` });

    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [{ path, hash: bytes.hash, size: bytes.size }],
      })
    ).toEqual([{ path, state: "in_deleted", itemId: staged.itemId }]);

    const restored = await admin.mutation(api.ingestion.restoreItems, { ids: [staged.itemId!] });
    expect(restored.changed).toBe(0);
    expect(restored.skipped).toEqual([{ id: staged.itemId, reason: "removed_in_onedrive" }]);
  });
});

describe("staging without storageId: bytes_known, failed retry, and bytes_missing", () => {
  it("reuses stored bytes to retry a failed row without re-uploading, and refuses bytes_missing if the blob is gone", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const path = `${HALDEN_FY}/Drafts/retry.docx`;
    const bytes = await upload(t, "retryable bytes");

    const [first] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, bytes)],
    });
    await t.mutation(internal.ingestion.markItemFailed, {
      itemId: first.itemId!,
      error: "transient parser crash",
    });

    // Failed row whose blob still exists -> bytes_known, and re-staging without storageId retries it.
    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [{ path, hash: bytes.hash, size: bytes.size }],
      })
    ).toEqual([{ path, state: "bytes_known" }]);

    const [retried] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, { hash: bytes.hash, size: bytes.size })],
    });
    expect(retried).toEqual({ path, outcome: "staged", itemId: first.itemId });
    expect((await t.run((ctx) => ctx.db.get(first.itemId!)))!).toMatchObject({
      status: "fetched",
      storageId: bytes.storageId,
    });
    expect((await t.run((ctx) => ctx.db.get(first.itemId!)))!.error).toBeUndefined();

    // Now fail it again and delete the underlying blob from storage -> new and bytes_missing.
    await t.mutation(internal.ingestion.markItemFailed, {
      itemId: first.itemId!,
      error: "failed again",
    });
    await t.run((ctx) => ctx.storage.delete(bytes.storageId));

    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [
          { path, hash: bytes.hash, size: bytes.size },
          { path: `${HALDEN_FY}/Drafts/other.docx`, hash: bytes.hash, size: bytes.size },
        ],
      })
    ).toEqual([
      { path, state: "new" },
      { path: `${HALDEN_FY}/Drafts/other.docx`, state: "new" },
    ]);

    expect(
      await admin.mutation(api.ingestion.stageImportFiles, {
        batchId,
        files: [
          fileArg(path, { hash: bytes.hash, size: bytes.size }),
          fileArg(`${HALDEN_FY}/Drafts/bad-hash.docx`, { hash: "not-hex", size: 5 }),
        ],
      })
    ).toEqual([
      { path, outcome: "refused", reason: "bytes_missing" },
      { path: `${HALDEN_FY}/Drafts/bad-hash.docx`, outcome: "refused", reason: "hash" },
    ]);
  });

  it("resumes a discovered row that waits for missing bytes", async () => {
    const { t, admin } = await setup();
    const path = `${HALDEN_FY}/Drafts/interrupted.docx`;
    const bytes = await upload(t, "interrupted upload bytes");
    const existingId = await t.run((ctx) =>
      ctx.db.insert("ingestionItems", {
        driveItemId: `local:${path}`,
        path,
        name: "interrupted.docx",
        docKind: "supporting",
        size: bytes.size,
        lastModifiedAt: 1000,
        contentHash: bytes.hash,
        pairGroupKey: "halden foods::2025",
        status: "discovered",
        updatedAt: Date.now(),
      })
    );

    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [{ path, hash: bytes.hash, size: bytes.size }],
      })
    ).toEqual([{ path, state: "new" }]);

    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const fresh = await upload(t, "interrupted upload bytes");
    const [outcome] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, fresh)],
    });
    expect(outcome).toEqual({ path, outcome: "staged", itemId: existingId });
    expect((await t.run((ctx) => ctx.db.get(existingId)))!).toMatchObject({
      status: "fetched",
      storageId: fresh.storageId,
    });
  });
});

describe("blob deletion safety on refused files", () => {
  it("never deletes blobs refused for missing (stale), not_this_batch, or in_use (claimed or referenced)", async () => {
    const { t, admin, admin1Id, writerId } = await setup();

    // 1. Blob uploaded BEFORE batch started -> not_this_batch, preserved even with bad file type.
    const beforeBatch = await upload(t, "uploaded before batch");
    vi.advanceTimersByTime(1000);
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 6, alreadyHere: 0 });

    const [notThisBatch] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(`${HALDEN_FY}/bad.dwg`, beforeBatch)],
    });
    expect(notThisBatch).toEqual({
      path: `${HALDEN_FY}/bad.dwg`,
      outcome: "refused",
      reason: "not_this_batch",
    });
    expect(await stored(t, beforeBatch.storageId)).not.toBeNull();

    // 2. Blob claimed by another user -> in_use, preserved even with junk path.
    const claimedOther = await upload(t, "claimed by writer");
    await t.run((ctx) =>
      ctx.db.insert("uploadClaims", {
        storageId: claimedOther.storageId,
        userId: writerId,
        claimedAt: Date.now(),
      })
    );
    const [otherClaimRes] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(`${HALDEN_FY}/.DS_Store`, claimedOther)],
    });
    expect(otherClaimRes).toEqual({
      path: `${HALDEN_FY}/.DS_Store`,
      outcome: "refused",
      reason: "in_use",
    });
    expect(await stored(t, claimedOther.storageId)).not.toBeNull();

    // 3. Blob claimed by THIS admin is accepted when unreferenced.
    const claimedMine = await upload(t, "claimed by admin");
    await t.run((ctx) =>
      ctx.db.insert("uploadClaims", {
        storageId: claimedMine.storageId,
        userId: admin1Id,
        claimedAt: Date.now(),
      })
    );
    const [ownClaimRes] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(`${HALDEN_FY}/own-claim.docx`, claimedMine)],
    });
    expect(ownClaimRes.outcome).toBe("staged");

    // 4. Blob already referenced by ingestionItems -> in_use, preserved.
    const [reusedStorageIdRes] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(`${HALDEN_FY}/steal.docx`, claimedMine)],
    });
    expect(reusedStorageIdRes).toEqual({
      path: `${HALDEN_FY}/steal.docx`,
      outcome: "refused",
      reason: "in_use",
    });
    expect(await stored(t, claimedMine.storageId)).not.toBeNull();

    // 5. Blob referenced by another table (companyFiles) -> in_use, preserved.
    const companyBlob = await upload(t, "company file blob");
    await t.run(async (ctx) => {
      const clientId = await ctx.db.insert("clients", {
        name: "Halden Foods",
        nameKey: "halden foods",
        status: "active",
        createdBy: admin1Id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await ctx.db.insert("companyFiles", {
        clientId,
        fileName: "existing.docx",
        fileType: "docx",
        storageId: companyBlob.storageId,
        category: "supporting",
        textLength: 0,
        hasText: false,
        textHash: "",
        textPreview: "",
        wordCount: 0,
        processingStatus: "ready",
        uploadedBy: admin1Id,
        createdAt: Date.now(),
      });
    });
    const [companyRefRes] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(`${HALDEN_FY}/other.docx`, companyBlob)],
    });
    expect(companyRefRes).toEqual({
      path: `${HALDEN_FY}/other.docx`,
      outcome: "refused",
      reason: "in_use",
    });
    expect(await stored(t, companyBlob.storageId)).not.toBeNull();

    // 6. Stale blob (> 1 hour old) -> missing, preserved even with invalid type;
    //    meanwhile a fresh blob uploaded in a 2-hour-old batch still succeeds.
    const staleBlob = await upload(t, "stale upload");
    vi.advanceTimersByTime(FRESH_UPLOAD_MS + 1);
    const freshInOldBatch = await upload(t, "fresh upload in old batch");
    const [staleRes, freshRes] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg(`${HALDEN_FY}/stale.dwg`, staleBlob),
        fileArg(`${HALDEN_FY}/late-but-fresh.docx`, freshInOldBatch),
      ],
    });
    expect(staleRes).toEqual({ path: `${HALDEN_FY}/stale.dwg`, outcome: "refused", reason: "missing" });
    expect(await stored(t, staleBlob.storageId)).not.toBeNull();
    expect(freshRes.outcome).toBe("staged");
  });

  it("deletes own uploads refused for path, junk, type, hash mismatch, empty, or path_taken, and never deletes reused blobs", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 10, alreadyHere: 0 });

    const bPath = await upload(t, "bad path bytes");
    const bJunk = await upload(t, "junk bytes");
    const bType = await upload(t, "wrong type bytes");
    const bBadHashFmt = await upload(t, "bad hash format");
    const bWrongHash = await upload(t, "real bytes");
    const bEmpty = await upload(t, "");

    const wrongHex = await sha256Hex("completely different bytes");
    const outcomes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg("../..", bPath),
        fileArg(`${HALDEN_FY}/~$LockFile.docx`, bJunk),
        fileArg(`${HALDEN_FY}/diagram.dwg`, bType),
        fileArg(`${HALDEN_FY}/a.docx`, { ...bBadHashFmt, hash: "zzzz" }),
        fileArg(`${HALDEN_FY}/b.docx`, { ...bWrongHash, hash: wrongHex }),
        fileArg(`${HALDEN_FY}/empty.docx`, bEmpty),
      ],
    });
    expect(outcomes).toEqual([
      { path: "../..", outcome: "refused", reason: "path" },
      { path: `${HALDEN_FY}/~$LockFile.docx`, outcome: "refused", reason: "junk" },
      { path: `${HALDEN_FY}/diagram.dwg`, outcome: "refused", reason: "type" },
      { path: `${HALDEN_FY}/a.docx`, outcome: "refused", reason: "hash" },
      { path: `${HALDEN_FY}/b.docx`, outcome: "refused", reason: "hash" },
      { path: `${HALDEN_FY}/empty.docx`, outcome: "refused", reason: "empty" },
    ]);
    for (const u of [bPath, bJunk, bType, bBadHashFmt, bWrongHash, bEmpty]) {
      expect(await stored(t, u.storageId)).toBeNull();
    }

    // Reused blob (no storageId) refused for junk or wrong type must NOT delete the stored blob.
    const good = await upload(t, "valid stored docx");
    await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(`${HALDEN_FY}/valid.docx`, good)],
    });
    const reusedRefusals = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg(`${HALDEN_FY}/.hidden/valid.docx`, { hash: good.hash, size: good.size }),
        fileArg(`${HALDEN_FY}/valid.dwg`, { hash: good.hash, size: good.size }),
      ],
    });
    expect(reusedRefusals).toEqual([
      { path: `${HALDEN_FY}/.hidden/valid.docx`, outcome: "refused", reason: "junk" },
      { path: `${HALDEN_FY}/valid.dwg`, outcome: "refused", reason: "type" },
    ]);
    expect(await stored(t, good.storageId)).not.toBeNull();
  });

  it("refuses with path_taken when all three page keys are held by other hashes, deleting ownUpload only", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const path = `${HALDEN_FY}/Drafts/crowded.docx`;
    const target = await upload(t, "target bytes for crowded path");
    const seed = await upload(t, "other stored bytes");
    await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(`${CEDARLINE_FY}/seed.docx`, seed)],
    });

    // Occupy all three candidate page keys for `target` with unrelated hashes.
    await t.run(async (ctx) => {
      for (const [idx, key] of [
        `local:${path}`,
        `local:${path}#${target.hash.slice(0, 12)}`,
        `local:${path}#${target.hash}`,
      ].entries()) {
        await ctx.db.insert("ingestionItems", {
          driveItemId: key,
          path,
          name: "crowded.docx",
          docKind: "supporting",
          size: 10,
          lastModifiedAt: 1,
          contentHash: `${idx}`.repeat(64),
          pairGroupKey: "halden foods::2025",
          status: "pending_review",
          updatedAt: Date.now(),
        });
      }
    });

    // Own upload -> path_taken, blob deleted.
    const [ownRes] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, target)],
    });
    expect(ownRes).toEqual({ path, outcome: "refused", reason: "path_taken" });
    expect(await stored(t, target.storageId)).toBeNull();

    // Occupy all three keys for `seed` too, then stage without storageId -> path_taken, seed blob kept.
    await t.run(async (ctx) => {
      for (const [idx, key] of [
        `local:${path}#${seed.hash.slice(0, 12)}`,
        `local:${path}#${seed.hash}`,
      ].entries()) {
        await ctx.db.insert("ingestionItems", {
          driveItemId: key,
          path,
          name: "crowded.docx",
          docKind: "supporting",
          size: 10,
          lastModifiedAt: 1,
          contentHash: `${idx + 5}`.repeat(64),
          pairGroupKey: "halden foods::2025",
          status: "pending_review",
          updatedAt: Date.now(),
        });
      }
    });
    const [reusedRes] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(path, { hash: seed.hash, size: seed.size })],
    });
    expect(reusedRes).toEqual({ path, outcome: "refused", reason: "path_taken" });
    expect(await stored(t, seed.storageId)).not.toBeNull();
  });
});

describe("context overriding path and new context companies", () => {
  it("overrides company, fiscal year, and category from context without creating a client row for a new company", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 3, alreadyHere: 0 });
    const b1 = await upload(t, "submitted doc overridden to supporting");
    const b2 = await upload(t, "loose file for brand new company");
    const b3 = await upload(t, "year-only context override");

    const outcomes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg("Halden Foods/2024 - Dec 31/Submitted/pd.docx", b1, {
          context: {
            companyName: "Northgate Labs",
            fiscalYearLabel: "2026 - Jul 31",
            category: "supporting",
          },
        }),
        fileArg("memo.docx", b2, {
          context: {
            companyName: "Bramble Creek/Robotics",
            fiscalYearLabel: "2026 - Mar 31",
            category: "final_pd",
          },
        }),
        fileArg("2023 - Dec 31/Drafts/plan.docx", b3, {
          context: { fiscalYearLabel: "2026 - Jul 31" },
        }),
      ],
    });
    expect(outcomes.map((o) => o.outcome)).toEqual(["staged", "staged", "staged"]);

    // 1. Company, year, and category all won over the path.
    expect((await t.run((ctx) => ctx.db.get(outcomes[0].itemId!)))!).toMatchObject({
      driveItemId: "local:Halden Foods/2024 - Dec 31/Submitted/pd.docx",
      path: "Northgate Labs/2026 - Jul 31/Submitted/pd.docx",
      clientName: "Northgate Labs",
      companyKey: "northgate labs",
      fiscalYear: 2026,
      fiscalYearEnd: Date.UTC(2026, 6, 31),
      category: "supporting",
      docKind: "supporting",
      pairGroupKey: "northgate labs::2026",
      editedLabels: ["company", "category"],
    });

    // 2. Non-existent company: sanitized slashes, no clients/companyFiles/brainSources created,
    //    sheetCompanies lists it as isNew: true with company: null.
    expect((await t.run((ctx) => ctx.db.get(outcomes[1].itemId!)))!).toMatchObject({
      driveItemId: "local:memo.docx",
      path: "Bramble Creek - Robotics/2026 - Mar 31/memo.docx",
      clientName: "Bramble Creek - Robotics",
      companyKey: "bramble creek - robotics",
      fiscalYear: 2026,
      category: "final_pd",
      docKind: "pd",
      editedLabels: ["company", "category"],
    });
    expect(await t.run((ctx) => ctx.db.query("clients").collect())).toEqual([]);
    expect(await t.run((ctx) => ctx.db.query("companyFiles").collect())).toEqual([]);
    expect(await t.run((ctx) => ctx.db.query("brainSources").collect())).toEqual([]);

    const bands = await admin.query(api.ingestion.sheetCompanies, {
      tab: "review",
      onlyToCheck: false,
      paginationOpts: { numItems: 20, cursor: null },
    });
    const newBand = bands.page.find((b) => b.companyKey === "bramble creek - robotics");
    expect(newBand).toMatchObject({
      displayName: "Bramble Creek - Robotics",
      isNew: true,
      company: null,
      total: 1,
    });

    // 3. Year-only context replaces a leading fiscal year folder while leaving company unset.
    const row3 = (await t.run((ctx) => ctx.db.get(outcomes[2].itemId!)))!;
    expect(row3.clientName).toBeUndefined();
    expect(row3.companyKey).toBeUndefined();
    expect(row3).toMatchObject({
      path: "2026 - Jul 31/Drafts/plan.docx",
      fiscalYear: 2026,
      category: "draft",
    });
  });

  it("preserves context-derived path and fiscal year when the same loose file is staged again without context", async () => {
    const { t, admin } = await setup();
    const batch1 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const bytes1 = await upload(t, "loose budget spreadsheet");
    const [first] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch1,
      files: [
        fileArg("budget.xlsx", bytes1, {
          context: {
            companyName: "Northgate Labs",
            fiscalYearLabel: "2026 - Jul 31",
            category: "supporting",
          },
        }),
      ],
    });
    expect(first.outcome).toBe("staged");

    // Second batch drops the same file with no context -> already_here must not wipe fiscal year or path.
    const batch2 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const bytes2 = await upload(t, "loose budget spreadsheet");
    const [second] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId: batch2,
      files: [fileArg("budget.xlsx", bytes2)],
    });
    expect(second).toEqual({ path: "budget.xlsx", outcome: "already_here", itemId: first.itemId });

    const row = (await t.run((ctx) => ctx.db.get(first.itemId!)))!;
    expect(row).toMatchObject({
      path: "Northgate Labs/2026 - Jul 31/budget.xlsx",
      clientName: "Northgate Labs",
      fiscalYear: 2026,
      fiscalYearLabel: "2026 - Jul 31",
      fiscalYearEnd: Date.UTC(2026, 6, 31),
      category: "supporting",
    });
  });
});

describe("file types, junk filters, and 15 MB vs 50 MB size boundaries", () => {
  it("refuses junk files, hidden folders, and unsupported types while accepting uppercase extensions", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 16, alreadyHere: 0 });

    const junkPaths = [
      `${HALDEN_FY}/.DS_Store`,
      `${HALDEN_FY}/Thumbs.db`,
      `${HALDEN_FY}/desktop.ini`,
      `${HALDEN_FY}/~$Report.docx`,
      `${HALDEN_FY}/.hidden/notes.docx`,
      `${HALDEN_FY}/__MACOSX/notes.docx`,
    ];
    const badTypePaths = [
      `${HALDEN_FY}/model.dwg`,
      `${HALDEN_FY}/photo.png`,
      `${HALDEN_FY}/archive.zip`,
      `${HALDEN_FY}/README`,
      `${HALDEN_FY}/macro.docm`,
    ];
    const goodUpperPaths = [
      `${HALDEN_FY}/A.DOCX`,
      `${HALDEN_FY}/B.DOC`,
      `${HALDEN_FY}/C.PDF`,
      `${HALDEN_FY}/D.TXT`,
      `${HALDEN_FY}/E.VTT`,
      `${HALDEN_FY}/F.XLSX`,
      `${HALDEN_FY}/G.XLS`,
      `${HALDEN_FY}/H.CSV`,
    ];

    const junkUploads = await Promise.all(junkPaths.map((_, i) => upload(t, `junk ${i}`)));
    const junkRes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: junkPaths.map((p, i) => fileArg(p, junkUploads[i])),
    });
    expect(junkRes.map((r) => [r.outcome, r.reason])).toEqual(junkPaths.map(() => ["refused", "junk"]));

    const badUploads = await Promise.all(badTypePaths.map((_, i) => upload(t, `bad ${i}`)));
    const badRes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: badTypePaths.map((p, i) => fileArg(p, badUploads[i])),
    });
    expect(badRes.map((r) => [r.outcome, r.reason])).toEqual(badTypePaths.map(() => ["refused", "type"]));

    const goodUploads = await Promise.all(goodUpperPaths.map((_, i) => upload(t, `good ${i}`)));
    const goodRes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: goodUpperPaths.map((p, i) => fileArg(p, goodUploads[i])),
    });
    expect(goodRes.every((r) => r.outcome === "staged")).toBe(true);
  });

  it("enforces exact 15 MB limit for docx and spreadsheets, and exact 50 MB limit for PDFs", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 6, alreadyHere: 0 });

    // Exactly 15 MB: accepted for docx and xlsx.
    const exact15Buf = new Uint8Array(MAX_FILE_BYTES);
    exact15Buf[0] = 1;
    const exact15Docx = await upload(t, exact15Buf);
    const exact15Xlsx = await upload(t, exact15Buf);
    // 15 MB + 1 byte: refused for docx, xlsx, csv, and blobs deleted.
    const over15Buf = new Uint8Array(MAX_FILE_BYTES + 1);
    over15Buf[0] = 2;
    const over15Docx = await upload(t, over15Buf);
    const over15Xlsx = await upload(t, over15Buf);
    const over15Csv = await upload(t, over15Buf);

    const res15 = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg(`${HALDEN_FY}/ok-15.docx`, exact15Docx),
        fileArg(`${HALDEN_FY}/ok-15.xlsx`, exact15Xlsx),
        fileArg(`${HALDEN_FY}/big-15.docx`, over15Docx),
        fileArg(`${HALDEN_FY}/big-15.xlsx`, over15Xlsx),
        fileArg(`${HALDEN_FY}/big-15.csv`, over15Csv),
      ],
    });
    expect(res15.map((r) => [r.outcome, r.reason])).toEqual([
      ["staged", undefined],
      ["staged", undefined],
      ["refused", "size"],
      ["refused", "size"],
      ["refused", "size"],
    ]);
    expect(await stored(t, over15Docx.storageId)).toBeNull();
    expect(await stored(t, over15Xlsx.storageId)).toBeNull();
    expect(await stored(t, over15Csv.storageId)).toBeNull();

    // Exactly 50 MB PDF: accepted. Reusing that 50 MB blob as a spreadsheet -> refused (size), PDF blob kept!
    const exact50Buf = new Uint8Array(MAX_LARGE_FILE_BYTES);
    exact50Buf[0] = 3;
    const exact50Pdf = await upload(t, exact50Buf);
    const [pdfOk, pdfReusedAsXlsx] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg(`${HALDEN_FY}/ok-50.pdf`, exact50Pdf),
        fileArg(`${HALDEN_FY}/reused-50.xlsx`, { hash: exact50Pdf.hash, size: exact50Pdf.size }),
      ],
    });
    expect(pdfOk.outcome).toBe("staged");
    expect(pdfReusedAsXlsx).toEqual({
      path: `${HALDEN_FY}/reused-50.xlsx`,
      outcome: "refused",
      reason: "size",
    });
    expect(await stored(t, exact50Pdf.storageId)).not.toBeNull();

    // 50 MB + 1 byte PDF: refused (size), blob deleted.
    const over50Buf = new Uint8Array(MAX_LARGE_FILE_BYTES + 1);
    over50Buf[0] = 4;
    const over50Pdf = await upload(t, over50Buf);
    const [pdfOver] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(`${HALDEN_FY}/over-50.pdf`, over50Pdf)],
    });
    expect(pdfOver).toEqual({ path: `${HALDEN_FY}/over-50.pdf`, outcome: "refused", reason: "size" });
    expect(await stored(t, over50Pdf.storageId)).toBeNull();
  });
});

describe("authorization: non-admin callers and cross-admin batch isolation", () => {
  it("blocks writers and unauthenticated callers on every page import function", async () => {
    const { t, admin, writer } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });

    for (const [caller, pattern] of [
      [writer, /Admin only/],
      [t, /Not authenticated/],
    ] as const) {
      await expect(caller.query(api.ingestion.importFilesHere, { files: [] })).rejects.toThrow(pattern);
      await expect(caller.mutation(api.ingestion.generateImportUploadUrls, { count: 1 })).rejects.toThrow(pattern);
      await expect(caller.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 })).rejects.toThrow(
        pattern
      );
      await expect(caller.mutation(api.ingestion.stageImportFiles, { batchId, files: [] })).rejects.toThrow(pattern);
      await expect(caller.mutation(api.ingestion.recordImportSkips, { batchId, skips: [] })).rejects.toThrow(pattern);
      await expect(
        caller.query(api.ingestion.importSkips, { paginationOpts: { numItems: 10, cursor: null } })
      ).rejects.toThrow(pattern);
      await expect(
        caller.mutation(api.ingestion.finishImportBatch, { batchId, failed: 0 })
      ).rejects.toThrow(pattern);
      await expect(caller.mutation(api.ingestion.reopenImportBatch, { batchId })).rejects.toThrow(pattern);
    }
  });

  it("blocks one admin from mutating another admin's batch or an uploader batch, while allowing reading skips", async () => {
    const { t, admin, admin2 } = await setup();
    const admin1Batch = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const uploaderBatchId = await t.run((ctx) =>
      ctx.db.insert("importBatches", {
        source: "uploader",
        batchKey: "up-1",
        startedAt: Date.now(),
        lastFileAt: Date.now(),
        added: 0,
        alreadyHere: 0,
        failed: 0,
        read: 0,
        couldNotRead: 0,
      })
    );

    for (const batchId of [admin1Batch, uploaderBatchId]) {
      await expect(admin2.mutation(api.ingestion.stageImportFiles, { batchId, files: [] })).rejects.toThrow(
        /another upload/
      );
      await expect(admin2.mutation(api.ingestion.recordImportSkips, { batchId, skips: [] })).rejects.toThrow(
        /another upload/
      );
      await expect(
        admin2.mutation(api.ingestion.finishImportBatch, { batchId, failed: 0 })
      ).rejects.toThrow(/another upload/);
      await expect(admin2.mutation(api.ingestion.reopenImportBatch, { batchId })).rejects.toThrow(
        /another upload/
      );
    }

    // Any admin may still inspect skips for any batch.
    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId: admin1Batch,
      skips: [{ path: `${HALDEN_FY}/bad.dwg`, reason: "file_type" }],
    });
    const visible = await admin2.query(api.ingestion.importSkips, {
      batchId: admin1Batch,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(visible.page).toHaveLength(1);
  });
});

describe("concurrent staging across two batches", () => {
  it("stages once and returns already_here for the loser when two batches stage the same file at once", async () => {
    const { t, admin, admin2 } = await setup();
    const batch1 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const batch2 = await admin2.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const path = `${HALDEN_FY}/Drafts/concurrent.docx`;
    const up1 = await upload(t, "same concurrent bytes");
    const up2 = await upload(t, "same concurrent bytes");

    const [[res1], [res2]] = await Promise.all([
      admin.mutation(api.ingestion.stageImportFiles, { batchId: batch1, files: [fileArg(path, up1)] }),
      admin2.mutation(api.ingestion.stageImportFiles, { batchId: batch2, files: [fileArg(path, up2)] }),
    ]);

    const outcomes = [res1.outcome, res2.outcome].sort();
    expect(outcomes).toEqual(["already_here", "staged"]);
    expect(res1.itemId).toBe(res2.itemId);

    const rows = await t.run((ctx) => ctx.db.query("ingestionItems").collect());
    expect(rows).toHaveLength(1);

    // Exactly one of the two uploads survived (the one held by the staged row), and the duplicate was deleted.
    const alive = [await stored(t, up1.storageId), await stored(t, up2.storageId)].filter(Boolean);
    expect(alive).toHaveLength(1);
    expect(rows[0].storageId).toBe(alive[0]!._id);

    const b1 = (await t.run((ctx) => ctx.db.get(batch1)))!;
    const b2 = (await t.run((ctx) => ctx.db.get(batch2)))!;
    expect(b1.added + b2.added).toBe(1);
    expect(b1.alreadyHere + b2.alreadyHere).toBe(1);
  });

  it("stages both rows cleanly when two batches concurrently stage different files at the same path", async () => {
    const { t, admin, admin2 } = await setup();
    const batch1 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const batch2 = await admin2.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const path = `${HALDEN_FY}/Drafts/same-name.docx`;
    const up1 = await upload(t, "batch one bytes");
    const up2 = await upload(t, "batch two bytes");

    const [[res1], [res2]] = await Promise.all([
      admin.mutation(api.ingestion.stageImportFiles, { batchId: batch1, files: [fileArg(path, up1)] }),
      admin2.mutation(api.ingestion.stageImportFiles, { batchId: batch2, files: [fileArg(path, up2)] }),
    ]);

    expect([res1.outcome, res2.outcome]).toEqual(["staged", "staged"]);
    expect(res1.itemId).not.toBe(res2.itemId);
    expect(await t.run((ctx) => ctx.db.query("ingestionItems").collect())).toHaveLength(2);
  });
});

describe("reapStuckReads on rows stuck in fetched", () => {
  it("respects the 10-minute minimum, the 2-hour no-job window, and fails missing-storageId rows immediately", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 3, alreadyHere: 0 });
    const bWithJob = await upload(t, "stuck with canceled job");
    const bNoJob = await upload(t, "legacy fetched without readJobId");

    const [withJob] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(`${HALDEN_FY}/with-job.docx`, bWithJob)],
    });
    const job1 = (await t.run((ctx) => ctx.db.get(withJob.itemId!)))!.readJobId!;
    await t.run((ctx) => ctx.scheduler.cancel(job1));

    const now = Date.now();
    const noJobId = await t.run((ctx) =>
      ctx.db.insert("ingestionItems", {
        driveItemId: `local:${HALDEN_FY}/no-job.docx`,
        path: `${HALDEN_FY}/no-job.docx`,
        name: "no-job.docx",
        docKind: "supporting",
        size: bNoJob.size,
        lastModifiedAt: 1,
        contentHash: bNoJob.hash,
        storageId: bNoJob.storageId,
        pairGroupKey: "halden foods::2025",
        status: "fetched",
        batchId,
        batchReadPending: true,
        updatedAt: now,
      })
    );
    const noStorageId = await t.run((ctx) =>
      ctx.db.insert("ingestionItems", {
        driveItemId: `local:${HALDEN_FY}/no-storage.docx`,
        path: `${HALDEN_FY}/no-storage.docx`,
        name: "no-storage.docx",
        docKind: "supporting",
        size: 10,
        lastModifiedAt: 1,
        contentHash: "b".repeat(64),
        pairGroupKey: "halden foods::2025",
        status: "fetched",
        batchId,
        batchReadPending: true,
        updatedAt: now,
      })
    );

    // At exactly 10 minutes: lt("updatedAt", now - 10m) is false, so nothing is touched.
    vi.setSystemTime(now + 10 * 60_000);
    await t.mutation(internal.ingestion.reapStuckReads, {});
    expect((await t.run((ctx) => ctx.db.get(withJob.itemId!)))!.readRetriedAt).toBeUndefined();
    expect((await t.run((ctx) => ctx.db.get(noJobId)))!.readRetriedAt).toBeUndefined();
    expect((await t.run((ctx) => ctx.db.get(noStorageId)))!.status).toBe("fetched");

    // At 10 minutes + 1 ms: withJob is retried once; legacy noJob stays waiting for 2h.
    vi.setSystemTime(now + 10 * 60_000 + 1);
    await t.mutation(internal.ingestion.reapStuckReads, {});
    expect((await t.run((ctx) => ctx.db.get(withJob.itemId!)))!.readRetriedAt).toBeDefined();
    expect((await t.run((ctx) => ctx.db.get(noJobId)))!.readRetriedAt).toBeUndefined();
    expect((await t.run((ctx) => ctx.db.get(noStorageId)))!.status).toBe("fetched");

    // At exactly 2 hours: still not past READ_STUCK_NO_JOB_MS (> not >=).
    vi.setSystemTime(now + 2 * 60 * 60_000);
    await t.mutation(internal.ingestion.reapStuckReads, {});
    expect((await t.run((ctx) => ctx.db.get(noJobId)))!.readRetriedAt).toBeUndefined();
    expect((await t.run((ctx) => ctx.db.get(noStorageId)))!.status).toBe("fetched");

    // At 2 hours + 1 ms: noJob is retried once; noStorage (no storageId) fails immediately with READING_STOPPED.
    vi.setSystemTime(now + 2 * 60 * 60_000 + 1);
    await t.mutation(internal.ingestion.reapStuckReads, {});
    const noJobAfter = (await t.run((ctx) => ctx.db.get(noJobId)))!;
    expect(noJobAfter.status).toBe("fetched");
    expect(noJobAfter.readRetriedAt).toBeDefined();
    expect(noJobAfter.readJobId).toBeDefined();
    expect((await t.run((ctx) => ctx.db.get(noStorageId)))!).toMatchObject({
      status: "failed",
      error: READING_STOPPED,
    });
  });

  it("caps each reapStuckReads run at 25 fixes and schedules a continuation for the rest", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 27, alreadyHere: 0 });
    const uploads = await Promise.all(Array.from({ length: 27 }, (_, i) => upload(t, `stuck-${i}`)));
    const staged = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: uploads.map((b, i) => fileArg(`${HALDEN_FY}/stuck-${i}.docx`, b)),
    });

    // Cancel every read job so all 27 are stuck.
    await t.run(async (ctx) => {
      for (const s of staged) {
        const row = (await ctx.db.get(s.itemId!))!;
        await ctx.scheduler.cancel(row.readJobId!);
      }
    });

    vi.advanceTimersByTime(11 * 60_000);
    const pendingReaps = async () =>
      (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter(
        (job) => job.name.includes("reapStuckReads") && job.state.kind === "pending"
      );

    await t.mutation(internal.ingestion.reapStuckReads, {});
    const rowsAfter1 = await t.run((ctx) => ctx.db.query("ingestionItems").collect());
    expect(rowsAfter1.filter((r) => r.readRetriedAt !== undefined)).toHaveLength(25);
    expect(await pendingReaps()).toHaveLength(1);

    // Run the continuation: finishes the remaining 2 and schedules no further run.
    const [cont] = await pendingReaps();
    await t.run((ctx) => ctx.scheduler.cancel(cont._id));
    await t.mutation(internal.ingestion.reapStuckReads, {});
    const rowsAfter2 = await t.run((ctx) => ctx.db.query("ingestionItems").collect());
    expect(rowsAfter2.filter((r) => r.readRetriedAt !== undefined)).toHaveLength(27);
    expect(await pendingReaps()).toHaveLength(0);
  });

  it("surfaces a missing_pd gap on its group transcript when a retried PD stops twice and fails", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const pdBytes = await upload(t, "Halden lone PD");
    const trBytes = await upload(t, "Halden transcript");
    const [pd, tr] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg(`${HALDEN_FY}/Submitted/pd.docx`, pdBytes),
        fileArg(`${HALDEN_FY}/WIP/Technical/Audio/call.vtt`, trBytes),
      ],
    });
    await t.mutation(internal.ingestion.markItemProcessed, {
      itemId: tr.itemId!,
      storageId: trBytes.storageId,
      text: "call transcript",
    });
    // Cancel PD read job, retry once, cancel again, fail on second reap.
    const firstJob = (await t.run((ctx) => ctx.db.get(pd.itemId!)))!.readJobId!;
    await t.run((ctx) => ctx.scheduler.cancel(firstJob));
    vi.advanceTimersByTime(11 * 60_000);
    await t.mutation(internal.ingestion.reapStuckReads, {});
    const secondJob = (await t.run((ctx) => ctx.db.get(pd.itemId!)))!.readJobId!;
    await t.run((ctx) => ctx.scheduler.cancel(secondJob));
    vi.advanceTimersByTime(11 * 60_000);
    await t.mutation(internal.ingestion.reapStuckReads, {});

    const failedPd = (await t.run((ctx) => ctx.db.get(pd.itemId!)))!;
    expect(failedPd).toMatchObject({
      status: "failed",
      error: READING_STOPPED,
    });
    // The sweep leaves the group's pairing to the delayed recheck (it may fail
    // 25 files in one run, too many group reads for one mutation): run it.
    await t.mutation(internal.ingestion.recheckPairGroups, { groupKeys: [failedPd.pairGroupKey] });
    expect((await t.run((ctx) => ctx.db.get(tr.itemId!)))!.pairStatus).toBe("missing_pd");
  });

  it("fails up to 25 files in one sweep without recomputing their pair groups inline, then rechecks each group once", async () => {
    const { t, admin } = await setup();
    // 26 companies, one lone transcript each: every failed file is its own group.
    const companies = Array.from({ length: 26 }, (_, i) => `Northgate Labs ${String.fromCharCode(65 + i)}`);
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 26, alreadyHere: 0 });
    const uploads = await Promise.all(companies.map((c) => upload(t, `${c} call`)));
    const staged = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: companies.map((c, i) => fileArg(`${c}/2026 - Jul 31/WIP/Technical/Audio/call.vtt`, uploads[i])),
    });
    // Every read stopped after its one retry: the next sweep fails them.
    await t.run(async (ctx) => {
      for (const s of staged) {
        const row = (await ctx.db.get(s.itemId!))!;
        await ctx.scheduler.cancel(row.readJobId!);
        await ctx.db.patch(row._id, { readRetriedAt: Date.now() });
      }
    });
    const groupsBefore = await t.run((ctx) => ctx.db.query("importPairRechecks").collect());
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await t.mutation(internal.ingestion.reapStuckReads, {});

    const rows = await t.run((ctx) => ctx.db.query("ingestionItems").collect());
    expect(rows.filter((r) => r.status === "failed")).toHaveLength(25);
    // No group was recomputed in the sweep: a lone transcript still has the
    // pairStatus it had, and each failed file's group waits for one recheck.
    const waiting = await t.run((ctx) => ctx.db.query("importPairRechecks").collect());
    const failedGroups = new Set(rows.filter((r) => r.status === "failed").map((r) => r.pairGroupKey));
    expect(new Set(waiting.map((w) => w.groupKey))).toEqual(
      new Set([...groupsBefore.map((w) => w.groupKey), ...failedGroups])
    );
    for (const key of failedGroups) expect(waiting.filter((w) => w.groupKey === key)).toHaveLength(1);
    const rechecks = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter(
      (job) => job.name.includes("recheckPairGroups") && job.state.kind === "pending"
    );
    expect(rechecks.length).toBeGreaterThan(0);
    for (const job of rechecks) expect((job.args[0] as { groupKeys: string[] }).groupKeys.length).toBeLessThanOrEqual(2);
  });
});

describe("delayed pair recheck (schedulePairRecheck and recheckPairGroups)", () => {
  it("coalesces within 10 minutes of dueAt, reschedules a lost recheck after 10 minutes, and chains >2 groups", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 5, alreadyHere: 0 });
    const companies = ["Alpha Co", "Beta Co", "Gamma Co", "Delta Co", "Epsilon Co"];
    const uploads = await Promise.all(companies.map((c) => upload(t, `${c} transcript`)));
    const staged = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: companies.map((c, i) => fileArg(`${c}/2025 - Jun 30/WIP/Technical/Audio/call.vtt`, uploads[i])),
    });

    const pairJobs = async () =>
      (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter(
        (job) => job.name.includes("recheckPairGroups") && job.state.kind === "pending"
      );

    // Process item 0 -> creates 1 importPairRechecks row with dueAt = now + 30s.
    await t.mutation(internal.ingestion.markItemProcessed, {
      itemId: staged[0].itemId!,
      storageId: uploads[0].storageId,
      text: "alpha",
    });
    const [firstRecheck] = await t.run((ctx) => ctx.db.query("importPairRechecks").collect());
    expect(firstRecheck).toBeDefined();
    const jobsBefore = (await pairJobs()).length;

    // Another read in Alpha Co 9 minutes after dueAt does NOT schedule a duplicate.
    const alpha2 = await upload(t, "Alpha Co transcript 2");
    const [a2] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg("Alpha Co/2025 - Jun 30/WIP/Technical/Audio/call2.vtt", alpha2)],
    });
    vi.setSystemTime(firstRecheck.dueAt + 9 * 60_000);
    await t.mutation(internal.ingestion.markItemProcessed, {
      itemId: a2.itemId!,
      storageId: alpha2.storageId,
      text: "alpha 2",
    });
    expect((await pairJobs()).length).toBe(jobsBefore);

    // Past 10 minutes after dueAt (lost recheck): patches dueAt in place and schedules again.
    const alpha3 = await upload(t, "Alpha Co transcript 3");
    const [a3] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg("Alpha Co/2025 - Jun 30/WIP/Technical/Audio/call3.vtt", alpha3)],
    });
    vi.setSystemTime(firstRecheck.dueAt + 10 * 60_000 + 1);
    await t.mutation(internal.ingestion.markItemProcessed, {
      itemId: a3.itemId!,
      storageId: alpha3.storageId,
      text: "alpha 3",
    });
    expect((await pairJobs()).length).toBe(jobsBefore + 1);
    expect(await t.run((ctx) => ctx.db.query("importPairRechecks").collect())).toHaveLength(1);

    // Process remaining 4 companies so we have 5 groups total, then test recheckPairGroups batching (2 per run).
    for (let i = 1; i < 5; i++) {
      await t.mutation(internal.ingestion.markItemProcessed, {
        itemId: staged[i].itemId!,
        storageId: uploads[i].storageId,
        text: `text ${i}`,
      });
    }
    expect(await t.run((ctx) => ctx.db.query("importPairRechecks").collect())).toHaveLength(5);

    const groupKeys = companies.map((c) => `${c.toLowerCase()}::2025`);
    // Empty call is a safe no-op.
    await t.mutation(internal.ingestion.recheckPairGroups, { groupKeys: [] });

    // Pass all 5 keys (with a duplicate) -> processes first 2, deletes their 2 recheck rows, chains the remaining 3.
    const beforeChain = (await pairJobs()).length;
    await t.mutation(internal.ingestion.recheckPairGroups, {
      groupKeys: [groupKeys[0], groupKeys[0], ...groupKeys.slice(1)],
    });
    expect(await t.run((ctx) => ctx.db.query("importPairRechecks").collect())).toHaveLength(3);
    const afterChain = await pairJobs();
    expect(afterChain.length).toBe(beforeChain + 1);
    expect(afterChain[afterChain.length - 1]!.args[0]).toEqual({ groupKeys: groupKeys.slice(2) });

    // Drain remaining 3 (2 then 1).
    await t.mutation(internal.ingestion.recheckPairGroups, { groupKeys: groupKeys.slice(2) });
    expect(await t.run((ctx) => ctx.db.query("importPairRechecks").collect())).toHaveLength(1);
    await t.mutation(internal.ingestion.recheckPairGroups, { groupKeys: groupKeys.slice(4) });
    expect(await t.run((ctx) => ctx.db.query("importPairRechecks").collect())).toEqual([]);

    for (const s of staged) {
      expect((await t.run((ctx) => ctx.db.get(s.itemId!)))!.pairStatus).toBe("missing_pd");
    }
  });
});

describe("sharded batch read counts and finishImportBatch", () => {
  it("sums legacy batch counts with shard rows, bounds shards at 16, and never double-counts", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 25, alreadyHere: 0 });
    // Seed legacy read counts on the batch row itself to prove backward compatibility.
    const legacyTime = Date.now() - 5000;
    await t.run((ctx) =>
      ctx.db.patch(batchId, { read: 2, couldNotRead: 1, lastReadAt: legacyTime })
    );

    const uploads = await Promise.all(Array.from({ length: 22 }, (_, i) => upload(t, `shard-item-${i}`)));
    const staged = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: uploads.map((b, i) => fileArg(`${HALDEN_FY}/shard-${i}.docx`, b)),
    });

    vi.advanceTimersByTime(10_000);
    // 18 succeed, 2 fail, 2 are rejected while still fetched.
    for (let i = 0; i < 18; i++) {
      await t.mutation(internal.ingestion.markItemProcessed, {
        itemId: staged[i].itemId!,
        storageId: uploads[i].storageId,
        text: `ok ${i}`,
      });
    }
    // Re-calling markItemProcessed and markItemFailed on already processed item must not double-count.
    await t.mutation(internal.ingestion.markItemProcessed, {
      itemId: staged[0].itemId!,
      storageId: uploads[0].storageId,
      text: "duplicate",
    });
    await t.mutation(internal.ingestion.markItemFailed, {
      itemId: staged[0].itemId!,
      error: "late error",
    });
    for (let i = 18; i < 20; i++) {
      await t.mutation(internal.ingestion.markItemFailed, {
        itemId: staged[i].itemId!,
        error: "corrupt",
      });
    }
    for (let i = 20; i < 22; i++) {
      await admin.mutation(api.ingestion.rejectItem, { itemId: staged[i].itemId!, note: "skip" });
    }

    // Batch row's own read/couldNotRead stayed untouched at legacy values (2, 1).
    const rawBatch = (await t.run((ctx) => ctx.db.get(batchId)))!;
    expect(rawBatch).toMatchObject({ added: 22, read: 2, couldNotRead: 1, lastReadAt: legacyTime });

    const shards = await t.run((ctx) =>
      ctx.db
        .query("importBatchReadCounts")
        .withIndex("by_batchId_and_shard", (q) => q.eq("batchId", batchId))
        .collect()
    );
    expect(shards.length).toBeGreaterThan(0);
    expect(shards.length).toBeLessThanOrEqual(16);

    const activity = await admin.query(api.ingestion.importActivity, {});
    const entry = activity!.find((b) => b._id === batchId)!;
    expect(entry).toMatchObject({
      added: 22,
      read: 2 + 22,
      couldNotRead: 1 + 2,
    });
    expect(entry.lastReadAt).toBeGreaterThan(legacyTime);

    const history = await admin.query(api.ingestion.importHistory, {
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(history.page.find((r) => r.key === batchId)).toMatchObject({
      added: 22,
      couldNotRead: 1 + 2,
    });
  });

  it("handles finishImportBatch alreadyHere accumulation, clamping, zero-toSend batches, and reopen", async () => {
    const { t, admin } = await setup();

    // toSend: 0 starts with sendingDone: true.
    const emptyBatch = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 4 });
    expect((await t.run((ctx) => ctx.db.get(emptyBatch)))!).toMatchObject({
      toSend: 0,
      sendingDone: true,
      alreadyHere: 4,
    });

    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 5, alreadyHere: 3 });
    expect((await t.run((ctx) => ctx.db.get(batchId)))!.sendingDone).toBe(false);

    // Negative, NaN, and 0 alreadyHere do not subtract or corrupt; decimals floor; >20000 clamps.
    await admin.mutation(api.ingestion.finishImportBatch, {
      batchId,
      failed: -4,
      alreadyHere: -10,
    });
    expect((await t.run((ctx) => ctx.db.get(batchId)))!).toMatchObject({
      sendingDone: true,
      failed: 0,
      alreadyHere: 3,
    });

    await admin.mutation(api.ingestion.reopenImportBatch, { batchId });
    expect((await t.run((ctx) => ctx.db.get(batchId)))!.sendingDone).toBe(false);

    await admin.mutation(api.ingestion.finishImportBatch, {
      batchId,
      failed: 2.9,
      alreadyHere: 4.8,
    });
    expect((await t.run((ctx) => ctx.db.get(batchId)))!).toMatchObject({
      sendingDone: true,
      failed: 2,
      alreadyHere: 7,
    });

    await admin.mutation(api.ingestion.finishImportBatch, {
      batchId,
      failed: 99_999,
      alreadyHere: 99_999,
    });
    expect((await t.run((ctx) => ctx.db.get(batchId)))!).toMatchObject({
      failed: 20_000,
      alreadyHere: 20_007,
    });

    // Non-finite numbers (NaN / Infinity) clamp safely to 0 and never corrupt the row.
    await admin.mutation(api.ingestion.finishImportBatch, {
      batchId,
      failed: Number.NaN,
      alreadyHere: Number.POSITIVE_INFINITY,
    });
    expect((await t.run((ctx) => ctx.db.get(batchId)))!).toMatchObject({
      failed: 0,
      alreadyHere: 20_007,
    });
  });

  it("staggers PDF reads by 2s, ignores untrusted file.name, and falls back on non-positive lastModifiedAt", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 4, alreadyHere: 0 });
    const now = Date.now();
    const pdf1 = await upload(t, "pdf one");
    const badPdf = await upload(t, "");
    const pdf2 = await upload(t, "pdf two");
    const docx = await upload(t, "word doc");

    const outcomes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg(`${HALDEN_FY}/p1.pdf`, pdf1, { name: "spoofed.exe", lastModifiedAt: 0 }),
        fileArg(`${HALDEN_FY}/empty.pdf`, badPdf),
        fileArg(`${HALDEN_FY}/p2.pdf`, pdf2, { lastModifiedAt: -50 }),
        fileArg(`${HALDEN_FY}/d1.docx`, docx, { lastModifiedAt: Number.NaN }),
      ],
    });
    expect(outcomes.map((o) => o.outcome)).toEqual(["staged", "refused", "staged", "staged"]);

    const r1 = (await t.run((ctx) => ctx.db.get(outcomes[0].itemId!)))!;
    const r2 = (await t.run((ctx) => ctx.db.get(outcomes[2].itemId!)))!;
    const r3 = (await t.run((ctx) => ctx.db.get(outcomes[3].itemId!)))!;
    expect(r1.name).toBe("p1.pdf");
    expect(r1.lastModifiedAt).toBe(now);
    expect(r2.lastModifiedAt).toBe(now);
    expect(r3.lastModifiedAt).toBe(now);

    const [j1, j2, j3] = await t.run(async (ctx) => [
      (await ctx.db.system.get("_scheduled_functions", r1.readJobId!))!,
      (await ctx.db.system.get("_scheduled_functions", r2.readJobId!))!,
      (await ctx.db.system.get("_scheduled_functions", r3.readJobId!))!,
    ]);
    // Refused empty PDF did not advance PDF stagger; pdf2 is 2000ms after pdf1, docx is 0ms.
    expect(j2.scheduledTime - j1.scheduledTime).toBe(2000);
    expect(j3.scheduledTime - j1.scheduledTime).toBe(0);
  });

  it("returns state new without throwing when importFilesHere receives invalid paths or malformed hashes", async () => {
    const { admin } = await setup();
    const validHash = await sha256Hex("valid");
    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [
          { path: "", hash: validHash, size: 5 },
          { path: "../..", hash: validHash, size: 5 },
          { path: `${HALDEN_FY}/a.docx`, hash: "", size: 5 },
          { path: `${HALDEN_FY}/b.docx`, hash: "not-a-sha256", size: 5 },
        ],
      })
    ).toEqual([
      { path: "", state: "new" },
      { path: "../..", state: "new" },
      { path: `${HALDEN_FY}/a.docx`, state: "new" },
      { path: `${HALDEN_FY}/b.docx`, state: "new" },
    ]);
  });
});

describe("skips pagination, deduplication, and ordering", () => {
  it("paginates skips with and without batchId, clamps numItems, and handles all 10 skip reasons", async () => {
    const { t, admin } = await setup();
    const b1 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });
    const b2 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });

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

    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(1000);
      await admin.mutation(api.ingestion.recordImportSkips, {
        batchId: b1,
        skips: [
          {
            path: `${HALDEN_FY}/s-${i}.bin`,
            size: i === 0 ? -5 : i * 100,
            reason: allReasons[i],
            detail: i === 1 ? "x".repeat(600) : `detail ${i}`,
          },
        ],
      });
    }
    for (let i = 6; i < 10; i++) {
      vi.advanceTimersByTime(1000);
      await admin.mutation(api.ingestion.recordImportSkips, {
        batchId: b2,
        skips: [{ path: `${CEDARLINE_FY}/s-${i}.bin`, reason: allReasons[i] }],
      });
    }

    // Walk b1 with page size 2 -> 3 pages, 6 items newest first.
    const b1Paths: string[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page: { page: Array<{ path: string; size?: number; detail?: string }>; isDone: boolean; continueCursor: string } =
        await admin.query(api.ingestion.importSkips, {
          batchId: b1,
          paginationOpts: { numItems: 2, cursor },
        });
      b1Paths.push(...page.page.map((r) => r.path));
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    expect(b1Paths).toEqual([5, 4, 3, 2, 1, 0].map((i) => `${HALDEN_FY}/s-${i}.bin`));

    // Negative size omitted; >500-char detail truncated to 500.
    const allPage = await admin.query(api.ingestion.importSkips, {
      paginationOpts: { numItems: 500, cursor: null },
    });
    expect(allPage.page).toHaveLength(10);
    expect(allPage.isDone).toBe(true);
    const s0 = allPage.page.find((r) => r.name === "s-0.bin")!;
    const s1 = allPage.page.find((r) => r.name === "s-1.bin")!;
    expect(s0.size).toBeUndefined();
    expect(s1.detail).toHaveLength(500);

    // numItems 0 is clamped to 1.
    const clamped = await admin.query(api.ingestion.importSkips, {
      paginationOpts: { numItems: 0, cursor: null },
    });
    expect(clamped.page).toHaveLength(1);
    expect(clamped.isDone).toBe(false);

    // Duplicate path within one call moving from b1 to b2 moves count once, not twice.
    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId: b2,
      skips: [
        { path: `${HALDEN_FY}/s-0.bin`, reason: "upload_failed" },
        { path: `${HALDEN_FY}/s-0.bin`, reason: "upload_failed" },
      ],
    });
    expect((await t.run((ctx) => ctx.db.get(b1)))!.skipped).toBe(5);
    expect((await t.run((ctx) => ctx.db.get(b2)))!.skipped).toBe(5);
  });

  it("lists a re-skipped file first (newest first) in importSkips both across all batches and within its new batch", async () => {
    const { admin } = await setup();
    const b1 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });
    const b2 = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });

    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId: b1,
      skips: [{ path: `${HALDEN_FY}/re-skipped.dwg`, reason: "file_type" }],
    });
    vi.advanceTimersByTime(5_000);
    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId: b2,
      skips: [{ path: `${HALDEN_FY}/middle.dwg`, reason: "file_type" }],
    });
    vi.advanceTimersByTime(5_000);
    // Re-skip the first file in b2: its createdAt is now the newest skip of all.
    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId: b2,
      skips: [{ path: `${HALDEN_FY}/re-skipped.dwg`, reason: "upload_failed", detail: "Failed today" }],
    });

    const all = await admin.query(api.ingestion.importSkips, {
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(all.page.map((r) => r.name)).toEqual(["re-skipped.dwg", "middle.dwg"]);

    const inB2 = await admin.query(api.ingestion.importSkips, {
      batchId: b2,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(inB2.page.map((r) => r.name)).toEqual(["re-skipped.dwg", "middle.dwg"]);
  });
});

describe("unicode, very long, and Windows-style paths", () => {
  it("normalizes Windows separators, traversal dots, and unicode paths consistently across check, stage, and skips", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 3, alreadyHere: 0 });
    const winPath = "Société Énergie\\2025 - Déc 31\\.\\Brouillons\\..\\Drafts\\Résumé #1 📄.docx";
    const posixPath = "Société Énergie/2025 - Déc 31/Brouillons/Drafts/Résumé #1 📄.docx";
    const cjkPath = "北門製造\\2025\\notes.docx";
    const b1 = await upload(t, "unicode french content");
    const b2 = await upload(t, "cjk content");

    const [r1, r2] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [fileArg(winPath, b1), fileArg(cjkPath, b2)],
    });
    expect(r1).toMatchObject({ path: winPath, outcome: "staged" });
    expect(r2).toMatchObject({ path: cjkPath, outcome: "staged" });

    const row1 = (await t.run((ctx) => ctx.db.get(r1.itemId!)))!;
    expect(row1.driveItemId).toBe(`local:${posixPath}`);
    expect(row1.path).toBe(posixPath);
    expect(row1.name).toBe("Résumé #1 📄.docx");

    // importFilesHere matches POSIX and Windows spellings to the same row, returning caller's path verbatim.
    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [
          { path: posixPath, hash: b1.hash, size: b1.size },
          { path: winPath, hash: b1.hash, size: b1.size },
        ],
      })
    ).toEqual([
      { path: posixPath, state: "here", itemId: r1.itemId },
      { path: winPath, state: "here", itemId: r1.itemId },
    ]);

    // Deleted unicode row is linked by recordImportSkips even when passed with Windows slashes.
    await t.mutation(internal.ingestion.markItemProcessed, {
      itemId: r1.itemId!,
      storageId: b1.storageId,
      text: "french",
    });
    await admin.mutation(api.ingestion.removeItems, { ids: [r1.itemId!] });
    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId,
      skips: [{ path: winPath, reason: "in_deleted" }],
    });
    const skips = await admin.query(api.ingestion.importSkips, {
      batchId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(skips.page[0]).toMatchObject({
      path: posixPath,
      itemId: r1.itemId,
      reason: "in_deleted",
    });
  });

  it("accepts 1024-char paths, refuses 1025-char paths and context overflow, and truncates long skip paths", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 3, alreadyHere: 0 });
    const prefix = `${HALDEN_FY}/`;
    const suffix = ".docx";
    const exact1024 = `${prefix}${"a".repeat(1024 - prefix.length - suffix.length)}${suffix}`;
    const over1025 = `${prefix}${"b".repeat(1025 - prefix.length - suffix.length)}${suffix}`;
    const near1024 = `Drafts/${"c".repeat(1020 - "Drafts/".length - suffix.length)}${suffix}`;

    expect(exact1024).toHaveLength(1024);
    expect(over1025).toHaveLength(1025);

    const bExact = await upload(t, "exact 1024");
    const bOver = await upload(t, "over 1025");
    const bCtxOverflow = await upload(t, "context pushes over 1024");

    // importFilesHere never throws on an over-long path.
    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [{ path: over1025, hash: bOver.hash, size: bOver.size }],
      })
    ).toEqual([{ path: over1025, state: "new" }]);

    const outcomes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        fileArg(exact1024, bExact),
        fileArg(over1025, bOver),
        fileArg(near1024, bCtxOverflow, { context: { companyName: "Northgate Labs" } }),
      ],
    });
    expect(outcomes).toEqual([
      { path: exact1024, outcome: "staged", itemId: expect.any(String) },
      { path: over1025, outcome: "refused", reason: "path" },
      { path: near1024, outcome: "refused", reason: "path" },
    ]);
    expect(await stored(t, bOver.storageId)).toBeNull();
    expect(await stored(t, bCtxOverflow.storageId)).toBeNull();

    // recordImportSkips stores an over-long path truncated to 1024 chars rather than rejecting.
    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId,
      skips: [{ path: over1025, reason: "refused", detail: "Path too long" }],
    });
    const skips = await admin.query(api.ingestion.importSkips, {
      batchId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(skips.page[0].path).toHaveLength(1024);
  });
});

describe("500-file scale calls within Convex read and write limits", () => {
  it("handles 500-file importFilesHere, 10x50 stageImportFiles, and 500 skips cleanly with exact counts", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 500, alreadyHere: 0 });

    // Create 10 distinct stored blobs reused across 500 files (500 unique paths, realistic dedupe + scale).
    const baseBlobs = await Promise.all(
      Array.from({ length: 10 }, (_, k) => upload(t, `corpus template ${k}`))
    );

    // Stage 500 files in 10 calls of 50 across 5 companies and 2 fiscal years.
    const companies = [
      "Halden Foods",
      "Cedarline Systems",
      "Northgate Labs",
      "Bramble Robotics",
      "Kestrel Bio",
    ];
    const allPaths: Array<{ path: string; hash: string; size: number }> = [];
    for (let chunk = 0; chunk < 10; chunk++) {
      const files = [];
      for (let j = 0; j < 50; j++) {
        const idx = chunk * 50 + j;
        const company = companies[idx % companies.length];
        const fy = idx % 2 === 0 ? "2025 - Jun 30" : "2026 - Jul 31";
        const path = `${company}/${fy}/Drafts/doc-${idx}.docx`;
        const blob = baseBlobs[idx % baseBlobs.length];
        allPaths.push({ path, hash: blob.hash, size: blob.size });
        // First 10 files carry their own uploads; remaining 490 reuse stored bytes via bytes_known!
        files.push(
          fileArg(
            path,
            idx < 10 ? blob : { hash: blob.hash, size: blob.size }
          )
        );
      }
      const res = await admin.mutation(api.ingestion.stageImportFiles, { batchId, files });
      expect(res).toHaveLength(50);
      expect(res.every((r) => r.outcome === "staged")).toBe(true);
    }

    // Verify all 500 rows exist and batch + company totals match.
    const batch = (await t.run((ctx) => ctx.db.get(batchId)))!;
    expect(batch.added).toBe(500);
    const totals = await admin.query(api.ingestion.sheetTotals, { tab: "review" });
    expect(totals).toMatchObject({ files: 500, companies: 5, beingRead: 500 });

    // One 500-file importFilesHere query mixing here, bytes_known (with 10+ matching hash rows), and new.
    const unknownHash = await sha256Hex("never uploaded");
    const mixed500 = [
      ...allPaths.slice(0, 200),
      ...Array.from({ length: 150 }, (_, i) => ({
        path: `${NORTHGATE_FY}/Extra/reused-${i}.docx`,
        hash: baseBlobs[i % baseBlobs.length].hash,
        size: baseBlobs[i % baseBlobs.length].size,
      })),
      ...Array.from({ length: 150 }, (_, i) => ({
        path: `${NORTHGATE_FY}/Extra/brand-new-${i}.docx`,
        hash: unknownHash,
        size: 14,
      })),
    ];
    expect(mixed500).toHaveLength(500);

    const checked = await admin.query(api.ingestion.importFilesHere, { files: mixed500 });
    expect(checked).toHaveLength(500);
    expect(checked.slice(0, 200).every((r) => r.state === "here" && r.itemId !== undefined)).toBe(true);
    expect(checked.slice(200, 350).every((r) => r.state === "bytes_known")).toBe(true);
    expect(checked.slice(350, 500).every((r) => r.state === "new")).toBe(true);

    // Record 500 skips in 200 + 200 + 100 calls and paginate through all 500.
    for (const [start, count] of [
      [0, 200],
      [200, 200],
      [400, 100],
    ] as const) {
      const skips = Array.from({ length: count }, (_, j) => ({
        path: `${HALDEN_FY}/Skip/item-${start + j}.dwg`,
        reason: "file_type" as const,
      }));
      expect(await admin.mutation(api.ingestion.recordImportSkips, { batchId, skips })).toBe(count);
    }
    expect((await t.run((ctx) => ctx.db.get(batchId)))!.skipped).toBe(500);

    let seen = 0;
    let cursor: string | null = null;
    for (;;) {
      const page: { page: unknown[]; isDone: boolean; continueCursor: string } = await admin.query(
        api.ingestion.importSkips,
        { batchId, paginationOpts: { numItems: 200, cursor } }
      );
      seen += page.page.length;
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    expect(seen).toBe(500);
  });
});

describe("a page stage call sent again after its reply was lost (Fable F19)", () => {
  it("answers already_here with the row for an upload its own row already holds, and keeps the bytes", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const path = `${NORTHGATE_FY}/Drafts/sent-twice.docx`;
    const bytes = await upload(t, "Northgate draft the page sent twice");
    const files = [fileArg(path, bytes, { context: { companyName: "Northgate Labs" } })];

    const [first] = await admin.mutation(api.ingestion.stageImportFiles, { batchId, files });
    expect(first.outcome).toBe("staged");
    const [again] = await admin.mutation(api.ingestion.stageImportFiles, { batchId, files });
    expect(again).toEqual({ path, outcome: "already_here", itemId: first.itemId });
    expect(await stored(t, bytes.storageId)).not.toBeNull();
    expect((await t.run((ctx) => ctx.db.get(batchId)))!).toMatchObject({ added: 1, alreadyHere: 0 });
    expect(await t.run((ctx) => ctx.db.query("ingestionItems").collect())).toHaveLength(1);

    // Deleted in between: the same call says it is on the Deleted tab.
    await t.run((ctx) => ctx.db.patch(first.itemId!, { status: "deleted" }));
    const [deleted] = await admin.mutation(api.ingestion.stageImportFiles, { batchId, files });
    expect(deleted).toEqual({ path, outcome: "in_deleted", itemId: first.itemId });
    expect(await stored(t, bytes.storageId)).not.toBeNull();
  });
});
