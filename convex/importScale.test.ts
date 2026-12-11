/// <reference types="vite/client" />
// The Import page and the desktop uploader at real scale (2026-12-10): the
// contract the page and the uploader call (importFilesHere,
// generateImportUploadUrls, stageImportFiles, recordImportSkips,
// importSkips and the uploader's JSON routes), the stuck-read sweep, the
// new file types and the classification fixes.
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import {
  classify,
  contextPath,
  INGEST_EXTENSIONS,
  isFiscalYearFolderName,
  LARGE_FILE_EXTENSIONS,
  MAX_FILE_BYTES,
  MAX_LARGE_FILE_BYTES,
  maxFileBytesFor,
} from "./lib/ingestionClassify";
import { READING_STOPPED } from "./ingestion";

const modules = import.meta.glob("./**/*.ts");
type T = ReturnType<typeof convexTest<typeof schema.tables>>;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const HALDEN_FY = "Halden Foods/2025 - Jun 30";
const KEY = "k".repeat(40);

async function setup() {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", { authId: "scale-admin", role: "admin", firstName: "Dana", lastName: "Whitlock" });
    await ctx.db.insert("users", { authId: "scale-writer", role: "writer", firstName: "Sam", lastName: "Okafor" });
  });
  return { t, admin: t.withIdentity({ subject: "scale-admin" }), writer: t.withIdentity({ subject: "scale-writer" }) };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Bytes stored as an upload URL stores them, with their hash and size. */
async function upload(t: T, text: string) {
  const storageId = await t.run((ctx) => ctx.storage.store(new Blob([text])));
  return { storageId, hash: await sha256Hex(text), size: new TextEncoder().encode(text).length };
}

function file(
  path: string,
  bytes: { storageId?: Id<"_storage">; hash: string; size: number },
  extra: { context?: { companyName?: string; fiscalYearLabel?: string; category?: "supporting" | "draft" | "final_pd" } } = {}
) {
  return {
    path,
    name: path.split("/").pop()!,
    size: bytes.size,
    lastModifiedAt: 1_700_000_000_000,
    hash: bytes.hash,
    ...(bytes.storageId ? { storageId: bytes.storageId } : {}),
    ...extra,
  };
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

describe("file types, sizes and classification (2026-12-10)", () => {
  it("takes spreadsheets as supporting files and allows 50 MB for PDFs only through upload URLs", () => {
    for (const ext of ["xlsx", "xls", "csv"]) expect(INGEST_EXTENSIONS.has(ext)).toBe(true);
    // A big workbook is unzipped whole and can run the reader out of memory: 15 MB.
    expect([...LARGE_FILE_EXTENSIONS]).toEqual(["pdf"]);
    for (const name of ["Budget.xlsx", "Hours.xls", "Hours.csv"]) {
      expect(maxFileBytesFor(name, "upload_url")).toBe(MAX_FILE_BYTES);
    }
    expect(maxFileBytesFor("Scan.pdf", "upload_url")).toBe(MAX_LARGE_FILE_BYTES);
    expect(maxFileBytesFor("Notes.docx", "upload_url")).toBe(MAX_FILE_BYTES);
    expect(maxFileBytesFor("Scan.pdf", "body")).toBe(MAX_FILE_BYTES);
    expect(MAX_LARGE_FILE_BYTES).toBe(50 * 1024 * 1024);
    expect(MAX_FILE_BYTES).toBe(15 * 1024 * 1024);
    // A spreadsheet is never a draft, a review copy or a PD.
    expect(classify(`${HALDEN_FY}/Drafts`, "Budget.xlsx").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/In Review`, "Hours.csv").category).toBe("supporting");
  });

  it("files PDFs under a work-in-progress or money folder as supporting, and keeps Word drafts there", () => {
    expect(classify(`${HALDEN_FY}/WIP/Financial Info`, "Invoice 0042.pdf").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/WIP`, "T2 return.pdf").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/WIP/Financial Info`, "Notes.docx").category).toBe("supporting");
    expect(classify(`${HALDEN_FY}/WIP`, "Notes.docx").category).toBe("draft");
    expect(classify(`${HALDEN_FY}/Drafts`, "Fermentation draft.pdf").category).toBe("draft");
    expect(classify(`${HALDEN_FY}/WIP/Technical/Audio`, "Call.vtt").category).toBe("transcript");
  });

  it("tells a fiscal year folder from a company folder", () => {
    for (const name of ["2026 - Jul 31", "2026-07-31", "FY2026", "FYE June 2025", "2025", "Year end Dec 31 2024"]) {
      expect(isFiscalYearFolderName(name)).toBe(true);
    }
    for (const name of ["Northgate Labs 2025", "Halden Foods", "Applications", "2025 R&D notes"]) {
      expect(isFiscalYearFolderName(name)).toBe(false);
    }
  });

  it("puts a path inside the company the admin picked, keeping a fiscal year folder as the year", () => {
    const halden = { companyName: "Halden Foods" };
    expect(contextPath("2026 - Jul 31/Drafts/a.docx", halden)).toBe("Halden Foods/2026 - Jul 31/Drafts/a.docx");
    expect(contextPath("a.docx", halden)).toBe("Halden Foods/a.docx");
    expect(contextPath("halden foods/2026/a.docx", halden)).toBe("Halden Foods/2026/a.docx");
    // The company under another spelling, above a fiscal year folder.
    expect(contextPath("Halden Foods Inc/2026/a.docx", halden)).toBe("Halden Foods/2026/a.docx");
    expect(contextPath("Submitted/a.docx", halden)).toBe("Halden Foods/Submitted/a.docx");
    // A fiscal year the page knows replaces the path's, or is put in.
    expect(contextPath("2026 - Jul 31/a.docx", { ...halden, fiscalYearLabel: "2026 - Jul 31" })).toBe(
      "Halden Foods/2026 - Jul 31/a.docx"
    );
    expect(contextPath("Submitted/a.docx", { ...halden, fiscalYearLabel: "FY2024" })).toBe("Halden Foods/FY2024/Submitted/a.docx");
    expect(contextPath("Cedarline Systems/2023/a.docx", { fiscalYearLabel: "2024 - Mar 31" })).toBe(
      "Cedarline Systems/2024 - Mar 31/a.docx"
    );
    expect(contextPath("a.docx", { fiscalYearLabel: "2024" })).toBe("a.docx");
    expect(contextPath("x/a.docx", { companyName: "Bad/Name" })).toBe("Bad - Name/x/a.docx");
    // Without a company the year folder stays the year and is never a company.
    expect(classify("2026 - Jul 31", "a.docx").clientName).toBeUndefined();
    // A fiscal year with no company replaces a path's first folder when it is a year.
    expect(contextPath("2026 - Jul 31/Drafts/a.docx", { fiscalYearLabel: "2025 - Mar 31" })).toBe("2025 - Mar 31/Drafts/a.docx");
    expect(classify("Halden Foods/2026 - Jul 31", "a.docx")).toMatchObject({ clientName: "Halden Foods", fiscalYear: 2026 });
  });
});

describe("importFilesHere and stageImportFiles (the page's contract)", () => {
  it("writes a new file once as fetched with its bytes, schedules its read and keeps the job", async () => {
    const { t, admin } = await setup();
    const bytes = await upload(t, "Halden fermentation notes");
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const path = `${HALDEN_FY}/WIP/notes.docx`;
    const [outcome] = await admin.mutation(api.ingestion.stageImportFiles, { batchId, files: [file(path, bytes)] });
    expect(outcome).toMatchObject({ path, outcome: "staged" });
    const row = (await rowAt(t, `local:${path}`))!;
    expect(row).toMatchObject({ _id: outcome.itemId, status: "fetched", storageId: bytes.storageId, batchId });
    const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const read = jobs.find((job) => job.name.includes("extractUploadedItem"))!;
    expect(read.args[0]).toEqual({ itemId: row._id });
    expect(row.readJobId).toBe(read._id);
    // Nothing reaches the Brain, a company or a project.
    const elsewhere = await t.run(async (ctx) => ({
      brain: await ctx.db.query("brainSources").collect(),
      clients: await ctx.db.query("clients").collect(),
      projects: await ctx.db.query("projects").collect(),
      companyFiles: await ctx.db.query("companyFiles").collect(),
    }));
    expect(elsewhere).toEqual({ brain: [], clients: [], projects: [], companyFiles: [] });
  });

  it("says here only for the same path and bytes, reuses stored bytes elsewhere and reports a deleted copy", async () => {
    const { t, admin, writer } = await setup();
    const text = "Cedarline sensor calibration log";
    const bytes = await upload(t, text);
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const path = `${HALDEN_FY}/Drafts/log.docx`;
    const [first] = await admin.mutation(api.ingestion.stageImportFiles, { batchId, files: [file(path, bytes)] });
    const moved = `${HALDEN_FY}/Archive/log.docx`;
    const asked = (paths: string[]) =>
      admin.query(api.ingestion.importFilesHere, { files: paths.map((p) => ({ path: p, hash: bytes.hash, size: bytes.size })) });
    expect(await asked([path, moved])).toEqual([
      { path, state: "here", itemId: first.itemId },
      { path: moved, state: "bytes_known" },
    ]);
    // The same bytes at a size that does not match are not reused.
    expect(
      await admin.query(api.ingestion.importFilesHere, { files: [{ path: moved, hash: bytes.hash, size: bytes.size + 1 }] })
    ).toEqual([{ path: moved, state: "new" }]);
    await expect(writer.query(api.ingestion.importFilesHere, { files: [] })).rejects.toThrow(/Admin only/);

    // Bytes known: staged with no upload, the stored bytes reused (not copied).
    const [reused] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [file(moved, { hash: bytes.hash, size: bytes.size })],
    });
    expect(reused).toMatchObject({ path: moved, outcome: "staged" });
    expect((await rowAt(t, `local:${moved}`))!.storageId).toBe(bytes.storageId);

    // Deleted (once read): the page is told, and the row is left as it is.
    await t.mutation(internal.ingestion.markItemProcessed, { itemId: first.itemId!, storageId: bytes.storageId, text: "log" });
    await admin.mutation(api.ingestion.removeItems, { ids: [first.itemId!] });
    expect(await asked([path])).toEqual([{ path, state: "in_deleted", itemId: first.itemId }]);
    const again = await upload(t, text);
    const [readded] = await admin.mutation(api.ingestion.stageImportFiles, { batchId, files: [file(path, again)] });
    expect(readded).toEqual({ path, outcome: "in_deleted", itemId: first.itemId });
    expect((await rowAt(t, `local:${path}`))!.status).toBe("deleted");
    expect(await stored(t, again.storageId)).toBeNull();
    // Put back still works from there.
    await admin.mutation(api.ingestion.restoreItems, { ids: [first.itemId!] });
    expect((await rowAt(t, `local:${path}`))!.status).not.toBe("deleted");

    // Staging with no upload and no stored bytes is refused, nothing deleted.
    const unknown = await sha256Hex("never stored");
    expect(
      await admin.mutation(api.ingestion.stageImportFiles, {
        batchId,
        files: [file(`${HALDEN_FY}/x.docx`, { hash: unknown, size: 5 })],
      })
    ).toEqual([{ path: `${HALDEN_FY}/x.docx`, outcome: "refused", reason: "bytes_missing" }]);
    expect(await stored(t, bytes.storageId)).not.toBeNull();
  });

  it("files a folder picked inside a company under that company, and a loose file keeps the company and category", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const inYear = await upload(t, "Northgate draft");
    const loose = await upload(t, "Northgate loose budget");
    const outcomes = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [
        file("2026 - Jul 31/Drafts/plan.docx", inYear, { context: { companyName: "Northgate Labs" } }),
        file("budget.xlsx", loose, {
          context: { companyName: "Northgate Labs", fiscalYearLabel: "2026 - Jul 31", category: "supporting" },
        }),
      ],
    });
    expect(outcomes.map((outcome) => outcome.outcome)).toEqual(["staged", "staged"]);
    // Keyed by the path the page sent, stored and classified under the company.
    const planRow = (await rowAt(t, "local:2026 - Jul 31/Drafts/plan.docx"))!;
    expect(planRow).toMatchObject({
      path: "Northgate Labs/2026 - Jul 31/Drafts/plan.docx",
      clientName: "Northgate Labs",
      companyKey: "northgate labs",
      fiscalYear: 2026,
      category: "draft",
    });
    const budgetRow = (await rowAt(t, "local:budget.xlsx"))!;
    expect(budgetRow).toMatchObject({
      path: "Northgate Labs/2026 - Jul 31/budget.xlsx",
      clientName: "Northgate Labs",
      fiscalYear: 2026,
      category: "supporting",
      // The company and category the admin picked are kept as set by a person.
      editedLabels: ["company", "category"],
    });
    // The page asks with the path it sent.
    expect(
      await admin.query(api.ingestion.importFilesHere, {
        files: [{ path: "budget.xlsx", hash: loose.hash, size: loose.size }],
      })
    ).toEqual([{ path: "budget.xlsx", state: "here", itemId: budgetRow._id }]);
  });

  it("deletes a file's earlier original and text when its bytes are replaced, unless another row holds them", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const v1 = await upload(t, "Cedarline report v1");
    const path = `${HALDEN_FY}/Drafts/report.docx`;
    const [first] = await admin.mutation(api.ingestion.stageImportFiles, { batchId, files: [file(path, v1)] });
    const textId = await t.run((ctx) => ctx.storage.store(new Blob(["Cedarline report v1 text"])));
    await t.mutation(internal.ingestion.markItemProcessed, { itemId: first.itemId!, storageId: v1.storageId, text: "v1", textStorageId: textId });
    // The uploader's key for the same path: a new version replaces the bytes.
    const v2 = await upload(t, "Cedarline report v2");
    const [second] = await t.mutation(internal.ingestion.stageUploaderFiles, {
      files: [{ path, size: v2.size, mtime: 2, hash: v2.hash, storageId: v2.storageId }],
    });
    expect(second).toMatchObject({ outcome: "staged", itemId: first.itemId });
    expect(await stored(t, v1.storageId)).toBeNull();
    expect(await stored(t, textId)).toBeNull();
    expect((await rowAt(t, `local:${path}`))!).toMatchObject({ status: "fetched", storageId: v2.storageId });

    // Bytes another row reuses stay.
    const shared = await upload(t, "Shared appendix");
    await admin.mutation(api.ingestion.stageImportFiles, { batchId, files: [file(`${HALDEN_FY}/a/appendix.docx`, shared)] });
    await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [file(`${HALDEN_FY}/b/appendix.docx`, { hash: shared.hash, size: shared.size })],
    });
    const v3 = await upload(t, "Appendix, edited");
    await t.mutation(internal.ingestion.stageUploaderFiles, {
      files: [{ path: `${HALDEN_FY}/a/appendix.docx`, size: v3.size, mtime: 3, hash: v3.hash, storageId: v3.storageId }],
    });
    expect(await stored(t, shared.storageId)).not.toBeNull();
  });

  it("gives up to 25 upload URLs to an admin only", async () => {
    const { admin, writer } = await setup();
    expect(await admin.mutation(api.ingestion.generateImportUploadUrls, { count: 3 })).toHaveLength(3);
    await expect(admin.mutation(api.ingestion.generateImportUploadUrls, { count: 26 })).rejects.toThrow(/1 to 25/);
    await expect(admin.mutation(api.ingestion.generateImportUploadUrls, { count: 0 })).rejects.toThrow(/1 to 25/);
    await expect(writer.mutation(api.ingestion.generateImportUploadUrls, { count: 1 })).rejects.toThrow(/Admin only/);
  });
});

describe("skipped files", () => {
  it("records why files were not taken in, counts them on the batch and lists them newest first", async () => {
    const { t, admin, writer } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });
    const other = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });
    expect(
      await admin.mutation(api.ingestion.recordImportSkips, {
        batchId,
        skips: [
          { path: `${HALDEN_FY}/drawing.dwg`, size: 2048, reason: "file_type" },
          { path: `${HALDEN_FY}/scan.pdf`, size: 80 * 1024 * 1024, reason: "too_large", detail: "Over 50 MB" },
        ],
      })
    ).toBe(2);
    vi.advanceTimersByTime(1000);
    await admin.mutation(api.ingestion.recordImportSkips, {
      batchId: other,
      skips: [{ path: "..\\..\\odd", reason: "upload_failed", detail: "Failed to fetch" }],
    });
    expect((await t.run((ctx) => ctx.db.get(batchId)))!.skipped).toBe(2);
    const mine = await admin.query(api.ingestion.importSkips, { batchId, paginationOpts: { numItems: 10, cursor: null } });
    expect(mine.page.map((row) => [row.name, row.extension, row.reason])).toEqual([
      ["scan.pdf", "pdf", "too_large"],
      ["drawing.dwg", "dwg", "file_type"],
    ]);
    const all = await admin.query(api.ingestion.importSkips, { paginationOpts: { numItems: 1, cursor: null } });
    expect(all.page.map((row) => [row.path, row.reason])).toEqual([["odd", "upload_failed"]]);
    await expect(
      writer.mutation(api.ingestion.recordImportSkips, { batchId, skips: [] })
    ).rejects.toThrow(/Admin only/);
    await expect(
      admin.mutation(api.ingestion.recordImportSkips, {
        batchId,
        skips: Array.from({ length: 201 }, () => ({ path: "a.dwg", reason: "file_type" as const })),
      })
    ).rejects.toThrow(/at most 200/);
  });
});

describe("the desktop uploader's JSON routes", () => {
  const post = (t: T, route: string, body: unknown, key = KEY) =>
    t.fetch(route, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify(body) });

  it("checks by path, size and time, stages uploaded bytes into its named run and records skips", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const path = "Cedarline Systems/2025 - Mar 31/Drafts/notes.docx";
    const bytes = await upload(t, "Cedarline notes from the laptop");

    expect(await (await post(t, "/ingestion/check", { files: [{ path, size: bytes.size, mtime: 5 }] })).json()).toEqual({
      results: [{ path, state: "new" }],
    });
    const urls = await (await post(t, "/ingestion/upload-url", { count: 2 })).json();
    expect(urls.urls).toHaveLength(2);
    expect((await post(t, "/ingestion/upload-url", { count: 26 })).status).toBe(400);

    const stage = await post(t, "/ingestion/stage", {
      batchKey: "run-1",
      files: [{ path, size: bytes.size, mtime: 5, hash: bytes.hash, storageId: bytes.storageId }],
    });
    expect(await stage.json()).toEqual({ results: [{ path, outcome: "staged" }] });
    const row = (await rowAt(t, `local:${path}`))!;
    expect(row).toMatchObject({ status: "fetched", storageId: bytes.storageId, category: "draft" });
    const batch = (await t.run((ctx) => ctx.db.get(row.batchId!)))!;
    expect(batch).toMatchObject({ source: "uploader", batchKey: "run-1", added: 1 });

    // Same size and time (or same hash): here, so nothing is hashed or sent.
    expect(
      await (
        await post(t, "/ingestion/check", {
          files: [
            { path, size: bytes.size, mtime: 5 },
            { path, size: bytes.size + 1, mtime: 5 },
            { path, size: 0, mtime: 0, hash: bytes.hash },
          ],
        })
      ).json()
    ).toEqual({
      results: [
        { path, state: "here" },
        { path, state: "changed" },
        { path, state: "here" },
      ],
    });
    // Sent again anyway: unchanged.
    expect(
      await (await post(t, "/ingestion/stage", { batchKey: "run-1", files: [{ path, size: bytes.size, mtime: 5, hash: bytes.hash }] })).json()
    ).toEqual({ results: [{ path, outcome: "unchanged" }] });

    expect(
      await (
        await post(t, "/ingestion/skips", {
          batchKey: "run-1",
          skips: [{ path: "Cedarline Systems/model.dwg", size: 10, reason: "file_type" }],
        })
      ).json()
    ).toEqual({ recorded: 1 });
    expect((await t.run((ctx) => ctx.db.get(batch._id)))!.skipped).toBe(1);

    // Deleted: in_deleted, never staged again silently.
    await t.mutation(internal.ingestion.markItemProcessed, { itemId: row._id, storageId: bytes.storageId, text: "notes" });
    await t.withIdentity({ subject: "scale-admin" }).mutation(api.ingestion.removeItems, { ids: [row._id] });
    expect(await (await post(t, "/ingestion/check", { files: [{ path, size: bytes.size, mtime: 5 }] })).json()).toEqual({
      results: [{ path, state: "in_deleted" }],
    });

    // Bad shapes and a wrong key are refused.
    expect((await post(t, "/ingestion/stage", { files: [{ path }] })).status).toBe(400);
    expect((await post(t, "/ingestion/skips", { skips: [{ path, reason: "nope" }] })).status).toBe(400);
    expect((await post(t, "/ingestion/check", { files: [] }, "w".repeat(40))).status).toBe(401);
    expect((await post(t, "/ingestion/stage", { files: Array.from({ length: 51 }, () => ({ path, size: 1, mtime: 1, hash: bytes.hash })) })).status).toBe(400);
  });

  it("refuses a stored file another row holds and a path the old route refused", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const bytes = await upload(t, "Halden PD");
    const outcome = await (
      await post(t, "/ingestion/stage", { files: [{ path: "loose-notes.docx", size: bytes.size, mtime: 1, hash: bytes.hash, storageId: bytes.storageId }] })
    ).json();
    expect(outcome).toEqual({ results: [{ path: "loose-notes.docx", outcome: "refused", reason: "path" }] });
    expect(await stored(t, bytes.storageId)).toBeNull();
    const notAnId = await (
      await post(t, "/ingestion/stage", { files: [{ path: `${HALDEN_FY}/a.docx`, size: 1, mtime: 1, hash: bytes.hash, storageId: "nope" }] })
    ).json();
    expect(notAnId).toEqual({ results: [{ path: `${HALDEN_FY}/a.docx`, outcome: "refused", reason: "missing" }] });
  });
});

describe("reads that stopped", () => {
  it("sends a stuck file back to be read once, then fails it with the reason", async () => {
    const { t, admin } = await setup();
    const bytes = await upload(t, "Northgate scan");
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const [staged] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [file(`${HALDEN_FY}/scan.docx`, bytes)],
    });
    const itemId = staged.itemId!;
    const row = async () => (await t.run((ctx) => ctx.db.get(itemId)))!;
    // A read still waiting is left alone.
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await t.mutation(internal.ingestion.reapStuckReads, {});
    expect((await row()).readRetriedAt).toBeUndefined();

    // The read ended without a result (the action died): sent back once.
    const firstJob = (await row()).readJobId!;
    await t.run((ctx) => ctx.scheduler.cancel(firstJob));
    await t.mutation(internal.ingestion.reapStuckReads, {});
    const retried = await row();
    expect(retried).toMatchObject({ status: "fetched" });
    expect(retried.readRetriedAt).toBeDefined();
    expect(retried.readJobId).not.toBe(firstJob);

    // It stopped again: failed with the reason, and its batch settles.
    await t.run((ctx) => ctx.scheduler.cancel(retried.readJobId!));
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await t.mutation(internal.ingestion.reapStuckReads, {});
    expect(await row()).toMatchObject({ status: "failed", error: READING_STOPPED });
    const activity = await admin.query(api.ingestion.importActivity, {});
    expect(activity!.find((batch) => batch._id === batchId)).toMatchObject({ read: 1, couldNotRead: 1 });
  });
});

describe("pairing after reads", () => {
  it("rechecks a company-year group once for reads that finish together, not once per read", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const a = await upload(t, "Halden transcript A");
    const b = await upload(t, "Halden transcript B");
    const staged = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [file(`${HALDEN_FY}/WIP/Technical/Audio/a.vtt`, a), file(`${HALDEN_FY}/WIP/Technical/Audio/b.vtt`, b)],
    });
    const pairJobs = async () =>
      (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter(
        (job) => job.name.includes("recheckPairGroups") && job.state.kind === "pending"
      );
    const before = (await pairJobs()).length;
    await t.mutation(internal.ingestion.markItemProcessed, { itemId: staged[0].itemId!, storageId: a.storageId, text: "a" });
    await t.mutation(internal.ingestion.markItemProcessed, { itemId: staged[1].itemId!, storageId: b.storageId, text: "b" });
    const jobs = await pairJobs();
    expect(jobs.length - before).toBe(1);
    expect(await t.run((ctx) => ctx.db.query("importPairRechecks").collect())).toHaveLength(1);
    const job = jobs[jobs.length - 1]!;
    await t.mutation(internal.ingestion.recheckPairGroups, job.args[0] as { groupKeys: string[] });
    expect(await t.run((ctx) => ctx.db.query("importPairRechecks").collect())).toEqual([]);
    const rows = await Promise.all(staged.map((outcome) => t.run((ctx) => ctx.db.get(outcome.itemId!))));
    expect(rows.map((row) => row!.pairStatus)).toEqual(["missing_pd", "missing_pd"]);
  });
});


describe("fix round 1 (2026-12-10)", () => {
  const post = (t: T, route: string, body: unknown) =>
    t.fetch(route, { method: "POST", headers: { Authorization: `Bearer ${KEY}` }, body: JSON.stringify(body) });

  it("reads the year from a path that starts at a fiscal year folder and leaves the company unset", async () => {
    expect(classify("2026 - Jul 31/Drafts", "plan.docx").companyKey).toBeUndefined();
    expect(classify("2026 - Jul 31/Drafts", "plan.docx")).toMatchObject({
      clientName: undefined,
      fiscalYear: 2026,
      fiscalYearLabel: "2026 - Jul 31",
      fiscalYearEnd: Date.UTC(2026, 6, 31),
      category: "draft",
    });
    expect(classify("2026 - Jul 31/Submitted", "Brining.docx")).toMatchObject({
      clientName: undefined,
      fiscalYear: 2026,
      category: "final_pd",
    });
    expect(classify("FY2025", "notes.docx")).toMatchObject({ clientName: undefined, fiscalYear: 2025, category: "supporting" });
    // A scheme-named file names its own company.
    expect(classify("2025 - Mar 31/Drafts", "04 CedarlineSystems 2025-03-31 W1.DW.PN ColdChainSensorDrift.docx")).toMatchObject({
      clientName: "Cedarline Systems",
      fiscalYear: 2025,
      category: "draft",
    });
    // A company folder is still a company folder.
    expect(classify("Halden Foods/2026 - Jul 31/Drafts", "plan.docx")).toMatchObject({ clientName: "Halden Foods", category: "draft" });
    expect(classify("", "loose.docx")).toMatchObject({ clientName: undefined, category: "unknown" });

    const { t, admin } = await setup();
    const bytes = await upload(t, "Halden plan with no company folder");
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const path = "2026 - Jul 31/Drafts/plan.docx";
    const [outcome] = await admin.mutation(api.ingestion.stageImportFiles, { batchId, files: [file(path, bytes)] });
    expect(outcome.outcome).toBe("staged");
    const row = (await rowAt(t, `local:${path}`))!;
    expect(row.clientName).toBeUndefined();
    expect(row.companyKey).toBeUndefined();
    expect(row).toMatchObject({ fiscalYear: 2026, category: "draft" });
    const companies = await t.run(async (ctx) => ({
      clients: await ctx.db.query("clients").collect(),
      bands: (await ctx.db.query("importCompanies").collect()).map((band) => band.displayName),
    }));
    expect(companies.clients).toEqual([]);
    expect(companies.bands.some((name) => /2026/.test(name))).toBe(false);
  });

  it("files money folders by whole words, so a tax credit or taxonomy folder keeps its drafts", () => {
    expect(classify(`${HALDEN_FY}/SR&ED Tax Credit/Drafts`, "x.docx").category).toBe("draft");
    expect(classify(`${HALDEN_FY}/Drafts/SR&ED Tax Credit`, "x.docx").category).toBe("draft");
    expect(classify(`${HALDEN_FY}/Drafts/Taxonomy`, "x.docx").category).toBe("draft");
    expect(classify(`${HALDEN_FY}/In Review/Taxation notes`, "x.docx").category).toBe("review_copy");
    for (const folder of ["Tax returns", "Tax Return", "Taxes", "Financial Info", "Financials", "Invoices", "Payroll", "Bank statements", "Expenses", "Receipts"]) {
      expect(classify(`${HALDEN_FY}/Drafts/${folder}`, "x.docx").category, folder).toBe("supporting");
    }
  });

  it("says here for an approved file's changed bytes once flagged, so the uploader stops sending them", async () => {
    const { t, admin } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const path = "Cedarline Systems/2025 - Mar 31/Drafts/approved.docx";
    const v1 = await upload(t, "Cedarline approved text");
    await post(t, "/ingestion/stage", { batchKey: "run-1", files: [{ path, size: v1.size, mtime: 5, hash: v1.hash, storageId: v1.storageId }] });
    const row = (await rowAt(t, `local:${path}`))!;
    await t.run((ctx) => ctx.db.patch(row._id, { status: "approved" }));

    // The file changed on the laptop: flagged once, its bytes not kept.
    const v2 = await upload(t, "Cedarline approved text, edited after approval");
    expect(
      await (await post(t, "/ingestion/stage", { batchKey: "run-2", files: [{ path, size: v2.size, mtime: 9, hash: v2.hash, storageId: v2.storageId }] })).json()
    ).toEqual({ results: [{ path, outcome: "unchanged" }] });
    expect(await stored(t, v2.storageId)).toBeNull();
    expect((await rowAt(t, `local:${path}`))!).toMatchObject({
      status: "approved",
      contentHash: v1.hash,
      changedAfterApprovalSize: v2.size,
      changedAfterApprovalHash: v2.hash,
    });

    // The next run: the same changed file is here, by size and time or by hash.
    const v3 = await sha256Hex("Cedarline approved text, edited again");
    expect(
      await (
        await post(t, "/ingestion/check", {
          files: [
            { path, size: v2.size, mtime: 9 },
            { path, size: 0, mtime: 0, hash: v2.hash },
            { path, size: v2.size + 7, mtime: 12 },
            { path, size: 0, mtime: 0, hash: v3 },
          ],
        })
      ).json()
    ).toEqual({
      results: [
        { path, state: "here" },
        { path, state: "here" },
        { path, state: "changed" },
        { path, state: "changed" },
      ],
    });
    // The page asks the same way.
    expect(await admin.query(api.ingestion.importFilesHere, { files: [{ path, hash: v2.hash, size: v2.size }] })).toEqual([
      { path, state: "here", itemId: row._id },
    ]);
  });

  it("drops the changed-after-approval flag when the file goes back to its approved bytes", async () => {
    const { t } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const path = "Cedarline Systems/2025 - Mar 31/Drafts/reverted.docx";
    const v1 = await upload(t, "Cedarline reverted text");
    await post(t, "/ingestion/stage", { batchKey: "run-1", files: [{ path, size: v1.size, mtime: 5, hash: v1.hash, storageId: v1.storageId }] });
    const row = (await rowAt(t, `local:${path}`))!;
    await t.run((ctx) => ctx.db.patch(row._id, { status: "approved" }));
    const v2 = await upload(t, "Cedarline reverted text, edited");
    await post(t, "/ingestion/stage", { batchKey: "run-2", files: [{ path, size: v2.size, mtime: 9, hash: v2.hash, storageId: v2.storageId }] });
    expect((await rowAt(t, `local:${path}`))!.changedAfterApprovalHash).toBe(v2.hash);

    // The file is put back to the bytes it was approved as.
    const back = await upload(t, "Cedarline reverted text");
    await post(t, "/ingestion/stage", { batchKey: "run-3", files: [{ path, size: back.size, mtime: 12, hash: back.hash, storageId: back.storageId }] });
    const after = (await rowAt(t, `local:${path}`))!;
    expect(after).toMatchObject({ status: "approved", contentHash: v1.hash, lastModifiedAt: 12 });
    expect(after.changedAfterApprovalHash).toBeUndefined();
    expect(after.changedAfterApprovalSize).toBeUndefined();
    expect(after.extractNote).toBeUndefined();
    expect(await (await post(t, "/ingestion/check", { files: [{ path, size: v1.size, mtime: 12 }] })).json()).toEqual({
      results: [{ path, state: "here" }],
    });
  });

  it("keeps the company the admin picked for a loose scheme-named PD whose name gives another company", async () => {
    const { t, admin } = await setup();
    const bytes = await upload(t, "A final PD named for another company");
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 1, alreadyHere: 0 });
    const name = "04 CedarlineSystems 2025-03-31 T0.DW ColdChain.docx";
    const [outcome] = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: [file(name, bytes, { context: { companyName: "Halden Foods" } })],
    });
    expect(outcome.outcome).toBe("staged");
    expect((await rowAt(t, `local:${name}`))!).toMatchObject({
      path: `Halden Foods/${name}`,
      clientName: "Halden Foods",
      companyKey: "halden foods",
      fiscalYear: 2025,
      category: "final_pd",
      pdNumber: "4",
      pairGroupKey: "halden foods::2025",
      editedLabels: ["company"],
    });
  });

  it("adds files found already here while sending to the batch when it finishes", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 10, alreadyHere: 2 });
    await admin.mutation(api.ingestion.finishImportBatch, { batchId, failed: 1, alreadyHere: 5 });
    expect((await t.run((ctx) => ctx.db.get(batchId)))!).toMatchObject({ alreadyHere: 7, failed: 1, sendingDone: true });
    await admin.mutation(api.ingestion.reopenImportBatch, { batchId });
    await admin.mutation(api.ingestion.finishImportBatch, { batchId, failed: 0 });
    expect((await t.run((ctx) => ctx.db.get(batchId)))!).toMatchObject({ alreadyHere: 7, failed: 0 });
  });

  it("keeps one skip row per source and path, moving it to the latest batch", async () => {
    const { t, admin } = await setup();
    vi.stubEnv("INGEST_API_KEY", KEY);
    const path = "Cedarline Systems/model.dwg";
    await post(t, "/ingestion/skips", { batchKey: "run-1", skips: [{ path, size: 10, reason: "file_type" }] });
    vi.advanceTimersByTime(1000);
    // The same path twice in one call, and again in the next run.
    await post(t, "/ingestion/skips", {
      batchKey: "run-2",
      skips: [
        { path, size: 12, reason: "too_large", detail: "Over 15 MB" },
        { path, size: 12, reason: "too_large", detail: "Over 15 MB" },
      ],
    });
    const rows = await t.run((ctx) => ctx.db.query("importSkips").collect());
    expect(rows).toHaveLength(1);
    const batches = await t.run((ctx) => ctx.db.query("importBatches").collect());
    const run1 = batches.find((batch) => batch.batchKey === "run-1")!;
    const run2 = batches.find((batch) => batch.batchKey === "run-2")!;
    expect(rows[0]).toMatchObject({ batchId: run2._id, source: "uploader", reason: "too_large", size: 12, detail: "Over 15 MB" });
    expect([run1.skipped, run2.skipped]).toEqual([0, 1]);

    // The page keeps its own row for the same path.
    const pageBatch = await admin.mutation(api.ingestion.startImportBatch, { toSend: 0, alreadyHere: 0 });
    await admin.mutation(api.ingestion.recordImportSkips, { batchId: pageBatch, skips: [{ path, reason: "file_type" }] });
    const after = await t.run((ctx) => ctx.db.query("importSkips").collect());
    expect(after.map((row) => row.source).sort()).toEqual(["page", "uploader"]);
    // The run's list shows the row that moved there.
    const listed = await admin.query(api.ingestion.importSkips, { batchId: run2._id, paginationOpts: { numItems: 10, cursor: null } });
    expect(listed.page.map((row) => row.path)).toEqual([path]);
  });

  it("finds the deleted file an in_deleted skip names under a page file's own key", async () => {
    const { t, admin } = await setup();
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: 2, alreadyHere: 0 });
    const path = `${HALDEN_FY}/Drafts/report.docx`;
    const first = await upload(t, "Halden report, first file");
    const second = await upload(t, "Halden report, another file with the same name");
    const [a] = await admin.mutation(api.ingestion.stageImportFiles, { batchId, files: [file(path, first)] });
    const [b] = await admin.mutation(api.ingestion.stageImportFiles, { batchId, files: [file(path, second)] });
    const bRow = (await t.run((ctx) => ctx.db.get(b.itemId!)))!;
    expect(bRow.driveItemId).toBe(`local:${path}#${second.hash.slice(0, 12)}`);
    await t.mutation(internal.ingestion.markItemProcessed, { itemId: b.itemId!, storageId: second.storageId, text: "report" });
    await admin.mutation(api.ingestion.removeItems, { ids: [b.itemId!] });
    await admin.mutation(api.ingestion.recordImportSkips, { batchId, skips: [{ path, reason: "in_deleted" }] });
    const [skip] = await t.run((ctx) => ctx.db.query("importSkips").collect());
    expect(skip.itemId).toBe(b.itemId);
    expect(skip.itemId).not.toBe(a.itemId);
  });

  it("counts finished reads off the batch row and adds them up for Activity and History", async () => {
    const { t, admin } = await setup();
    const texts = Array.from({ length: 6 }, (_, n) => `Halden transcript ${n}`);
    const batchId = await admin.mutation(api.ingestion.startImportBatch, { toSend: texts.length, alreadyHere: 0 });
    const uploads = await Promise.all(texts.map((text) => upload(t, text)));
    const staged = await admin.mutation(api.ingestion.stageImportFiles, {
      batchId,
      files: uploads.map((bytes, n) => file(`${HALDEN_FY}/WIP/Technical/Audio/${n}.vtt`, bytes)),
    });
    for (const [n, outcome] of staged.slice(0, 5).entries()) {
      await t.mutation(internal.ingestion.markItemProcessed, { itemId: outcome.itemId!, storageId: uploads[n].storageId, text: "t" });
    }
    await t.mutation(internal.ingestion.markItemFailed, { itemId: staged[5].itemId!, error: "Could not read" });
    // The batch row is not written by reads.
    expect((await t.run((ctx) => ctx.db.get(batchId)))!).toMatchObject({ added: 6, read: 0, couldNotRead: 0 });
    const shards = await t.run((ctx) => ctx.db.query("importBatchReadCounts").collect());
    expect(shards.length).toBeGreaterThan(0);
    expect(shards.length).toBeLessThanOrEqual(16);
    const activity = await admin.query(api.ingestion.importActivity, {});
    expect(activity!.find((batch) => batch._id === batchId)).toMatchObject({ added: 6, read: 6, couldNotRead: 1 });
    expect(activity!.find((batch) => batch._id === batchId)!.lastReadAt).toBeDefined();
    const history = await admin.query(api.ingestion.importHistory, { paginationOpts: { numItems: 10, cursor: null } });
    expect(history.page.find((row) => row.key === batchId)).toMatchObject({ added: 6, couldNotRead: 1 });
  });
});
