/// <reference types="vite/client" />
// The Brain check owner answers (2026-11-18 (second), docs/product-domain.md):
// "Put back in Brain check" undoes Keep out (Admins only), and the Brain
// check lists the last three fiscal years first, then writers by highest
// weight. Every company and person here is made up. No embedding runs: the
// embed pool's enqueue is stubbed, and fetch refuses, so nothing reaches
// Voyage.
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ConvexError } from "convex/values";
import { Workpool } from "@convex-dev/workpool";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { classify } from "./lib/ingestionClassify";
import { addShare, countShareOf, countsOf, emptyImportCounts } from "./lib/importCompanyCounts";
import type { ImportCounts } from "./lib/ingestionSheetValidators";
import schema from "./schema";
import workpoolSchema from "../node_modules/@convex-dev/workpool/src/component/schema.js";

const modules = import.meta.glob("./**/*.ts");
const workpoolModules = import.meta.glob("../node_modules/@convex-dev/workpool/src/component/**/*.ts");
type T = ReturnType<typeof convexTest<typeof schema.tables>>;
type Admin = ReturnType<T["withIdentity"]>;

let enqueue: MockInstance;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("VOYAGE_API_KEY", "test-voyage-key");
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error("No network in these tests");
  }));
  enqueue = vi.spyOn(Workpool.prototype, "enqueueAction").mockResolvedValue("work-1" as never);
});
afterEach(() => {
  enqueue.mockRestore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function setup() {
  const t = convexTest(schema, modules);
  t.registerComponent("embedPool", workpoolSchema, workpoolModules);
  const ids = await t.run(async (ctx) => ({
    adminId: await ctx.db.insert("users", { authId: "check-admin", role: "admin", isOwner: true, firstName: "Jordan", lastName: "Ellis" }),
    tracyId: await ctx.db.insert("users", { authId: "check-tracy", role: "writer", firstName: "Tracy", lastName: "Lindqvist", initials: "TL" }),
    managerId: await ctx.db.insert("users", { authId: "check-manager", role: "manager", firstName: "Lee" }),
  }));
  return {
    t,
    ...ids,
    admin: t.withIdentity({ subject: "check-admin" }),
    manager: t.withIdentity({ subject: "check-manager" }),
  };
}

const FY = "Cedarline Systems/2025 - Mar 31";
const pdPath = (n: number, initials: string) =>
  `${FY}/Submitted/${String(n).padStart(2, "0")} CedarlineSystems 2025-03-31 T2.${initials}.PN ColdChainSensorDrift${n}.docx`;
const pdText = (n: number) =>
  [
    `Cedarline Systems built cold chain sensor number ${n} that drifts less in freezers.`,
    "Field of science or technology: 2.02.09",
    `We tested the sensor at minus ${20 + n} degrees for six weeks.`,
  ].join("\n");

async function stagePd(t: T, n: number, initials: string): Promise<Id<"ingestionItems">> {
  const path = pdPath(n, initials);
  const segments = path.split("/");
  const name = segments.pop()!;
  const meta = classify(segments.join("/"), name);
  const driveItemId = `drive-${path}`;
  await t.mutation(internal.ingestion.upsertDiscoveredItem, {
    driveItemId,
    path,
    name,
    clientName: meta.clientName,
    fiscalYearLabel: meta.fiscalYearLabel,
    fiscalYear: meta.fiscalYear,
    docKind: meta.docKind,
    size: 2048,
    lastModifiedAt: 1_700_000_000_000,
    contentHash: `bytes-${path}`,
    pairGroupKey: meta.pairGroupKey,
  });
  const row = await t.run((ctx) =>
    ctx.db.query("ingestionItems").withIndex("by_driveItemId", (q) => q.eq("driveItemId", driveItemId)).unique()
  );
  const text = pdText(n);
  const { storageId, textStorageId } = await t.run(async (ctx) => ({
    storageId: await ctx.storage.store(new Blob(["original bytes"])),
    textStorageId: await ctx.storage.store(new Blob([text], { type: "text/plain" })),
  }));
  await t.mutation(internal.ingestion.markItemProcessed, {
    itemId: row!._id,
    storageId,
    text,
    textStorageId,
    documentScienceCode: "2.02.09",
  });
  return row!._id;
}

async function approve(t: T, admin: Admin, ids: Id<"ingestionItems">[]) {
  const known = await t.run((ctx) => ctx.db.query("clients").withIndex("by_nameKey", (q) => q.eq("nameKey", "cedarline systems")).first());
  if (!known) await admin.mutation(api.ingestion.setNewCompanyIndustry, { companyKey: "cedarline systems", industry: "manufacturing" });
  await admin.mutation(api.ingestion.approveFiles, { ids });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

async function inBrain(t: T, admin: Admin, id: Id<"ingestionItems">): Promise<Id<"brainSources">> {
  if ((await item(t, id)).status !== "approved") await approve(t, admin, [id]);
  const preview = await admin.action(api.ingestion.previewBrainCopy, { itemId: id, alsoRemove: [] });
  if (!preview.ok) throw new Error(`no preview: ${preview.reason}`);
  const added = await admin.action(api.ingestion.addToBrain, { itemId: id, alsoRemove: [], seen: preview.seen });
  if (!added.ok) throw new Error(`not added: ${added.reason}`);
  return added.sourceId;
}

async function item(t: T, id: Id<"ingestionItems">): Promise<Doc<"ingestionItems">> {
  const row = await t.run((ctx) => ctx.db.get(id));
  if (!row) throw new Error("item missing");
  return row;
}

const writerOf = async (t: T, id: Id<"ingestionItems">) => (await t.run(async (ctx) => ctx.db.get((await ctx.db.get(id))!.writerId!)))!;
const source = (t: T, id: Id<"brainSources">) => t.run((ctx) => ctx.db.get(id));
const card = (t: T, id: Id<"brainSources">) =>
  t.run((ctx) => ctx.db.query("brainSourceCards").withIndex("by_sourceId", (q) => q.eq("sourceId", id)).unique());
const relabels = (t: T, id: Id<"brainSources">) =>
  t.run(async (ctx) =>
    (await ctx.db.query("brainAuditLog").collect()).filter((row) => row.sourceId === id && row.action === "relabel")
  );
const embedsQueued = () => enqueue.mock.calls.length;

const settle = (t: T) => t.finishAllScheduledFunctions(vi.runAllTimers);

function refusal(err: unknown) {
  return err instanceof ConvexError ? (err.data as { code: string; message: string }) : null;
}
const errorOf = async (promise: Promise<unknown>) => refusal(await promise.catch((e: unknown) => e))?.message;

/** Every company band equals a recount of its files (the Brain check count included). */
async function expectCountsMatchRecount(t: T) {
  const { items, bands } = await t.run(async (ctx) => ({
    items: await ctx.db.query("ingestionItems").collect(),
    bands: await ctx.db.query("importCompanies").collect(),
  }));
  const recount: Record<string, ImportCounts> = {};
  for (const row of items) {
    const share = countShareOf(row);
    if (!share) continue;
    const key = `${share.sheetTab}|${share.companyKey}`;
    recount[key] = addShare(recount[key] ?? emptyImportCounts(), share, 1);
  }
  const stored: Record<string, ImportCounts> = {};
  for (const band of bands) stored[`${band.sheetTab}|${band.companyKey}`] = countsOf(band);
  expect(stored).toEqual(recount);
}

const events = (t: T, itemId: Id<"ingestionItems">) =>
  t.run((ctx) => ctx.db.query("importFileEvents").withIndex("by_itemId_and_at", (q) => q.eq("itemId", itemId)).collect());

const waitingIds = async (admin: Admin) =>
  (await admin.query(api.ingestion.brainCheckFiles, { paginationOpts: { cursor: null, numItems: 25 } })).page.map((row) => row._id);

describe("Put back in Brain check", () => {
  it("puts a kept out final PD back to waiting, counts it again, and writes one event", async () => {
    const { t, admin, adminId } = await setup();
    const pd = await stagePd(t, 1, "TL");
    await approve(t, admin, [pd]);
    await admin.mutation(api.ingestion.keepOutOfBrain, { itemId: pd });
    expect(await item(t, pd)).toMatchObject({ brainCheck: "kept_out", brainCheckedBy: adminId });
    expect(await waitingIds(admin)).toEqual([]);
    const band = async () =>
      (await t.run((ctx) => ctx.db.query("importCompanies").collect())).find((row) => row.sheetTab === "approved")?.brainCheck ?? 0;
    expect(await band()).toBe(0);

    const result = await admin.mutation(api.ingestion.reopenBrainCheck, { ids: [pd, pd] });
    expect(result).toEqual({ reopened: [pd], refused: [] });
    const after = await item(t, pd);
    expect(after).toMatchObject({ status: "approved", brainCheck: "waiting" });
    expect(after.brainCheckedBy).toBeUndefined();
    expect(after.brainCheckedAt).toBeUndefined();
    expect(after.companyFileId).toBeDefined();
    expect(await band()).toBe(1);
    await expectCountsMatchRecount(t);
    expect(await waitingIds(admin)).toEqual([pd]);
    expect((await events(t, pd)).map((row) => [row.action, row.userId])).toEqual([["reopen_brain_check", adminId]]);
    expect((await admin.query(api.ingestion.importFileEvents, { id: pd })).map((row) => [row.action, row.by])).toEqual([
      ["reopen_brain_check", "Jordan Ellis"],
    ]);

    // It can be checked and added now, like any waiting PD.
    const preview = await admin.action(api.ingestion.previewBrainCopy, { itemId: pd, alsoRemove: [] });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    const added = await admin.action(api.ingestion.addToBrain, { itemId: pd, alsoRemove: [], seen: preview.seen });
    expect(added.ok).toBe(true);
    await expectCountsMatchRecount(t);
  });

  it("refuses, by file, one that is waiting, added, not a final PD, not approved or gone, and changes nothing", async () => {
    const { t, admin } = await setup();
    const waiting = await stagePd(t, 1, "TL");
    const added = await stagePd(t, 2, "TL");
    const onReview = await stagePd(t, 3, "TL");
    const transcriptPath = `${FY}/WIP/Technical/Audio/Interview with the lab.txt`;
    const segments = transcriptPath.split("/");
    const name = segments.pop()!;
    const meta = classify(segments.join("/"), name);
    await t.mutation(internal.ingestion.upsertDiscoveredItem, {
      driveItemId: "drive-transcript",
      path: transcriptPath,
      name,
      clientName: meta.clientName,
      fiscalYearLabel: meta.fiscalYearLabel,
      fiscalYear: meta.fiscalYear,
      docKind: meta.docKind,
      size: 10,
      lastModifiedAt: 1,
      contentHash: "bytes-transcript",
      pairGroupKey: meta.pairGroupKey,
    });
    const transcript = (await t.run((ctx) =>
      ctx.db.query("ingestionItems").withIndex("by_driveItemId", (q) => q.eq("driveItemId", "drive-transcript")).unique()
    ))!._id;
    await t.run((ctx) => ctx.db.patch(transcript, { status: "approved", sheetTab: "approved", category: "transcript", brainCheck: "kept_out" }));
    await approve(t, admin, [waiting, added]);
    await inBrain(t, admin, added);
    const gone = await stagePd(t, 4, "TL");
    await t.run((ctx) => ctx.db.delete(gone));

    const before = await t.run((ctx) => ctx.db.query("ingestionItems").collect());
    const result = await admin.mutation(api.ingestion.reopenBrainCheck, { ids: [waiting, added, onReview, transcript, gone] });
    expect(result).toEqual({
      reopened: [],
      refused: [
        { id: waiting, reason: "not_kept_out" },
        { id: added, reason: "not_kept_out" },
        { id: onReview, reason: "not_approved" },
        { id: transcript, reason: "not_final_pd" },
        { id: gone, reason: "missing" },
      ],
    });
    expect(await t.run((ctx) => ctx.db.query("ingestionItems").collect())).toEqual(before);
    expect(await t.run((ctx) => ctx.db.query("importFileEvents").collect())).toEqual([]);
  });

  it("is Admin only, and takes 1 to 100 files", async () => {
    const { t, admin, manager } = await setup();
    const pd = await stagePd(t, 1, "TL");
    await approve(t, admin, [pd]);
    await admin.mutation(api.ingestion.keepOutOfBrain, { itemId: pd });
    await expect(manager.mutation(api.ingestion.reopenBrainCheck, { ids: [pd] })).rejects.toThrow("Admin only");
    expect(await errorOf(admin.mutation(api.ingestion.reopenBrainCheck, { ids: [] }))).toBe("Select at least one file.");
    expect(await errorOf(admin.mutation(api.ingestion.reopenBrainCheck, { ids: Array(101).fill(pd) }))).toBe(
      "Put back up to 100 files at a time."
    );
    expect((await item(t, pd)).brainCheck).toBe("kept_out");
  });

  it("a PD sent back meanwhile is refused as no longer approved", async () => {
    const { t, admin } = await setup();
    const pd = await stagePd(t, 1, "TL");
    await approve(t, admin, [pd]);
    await admin.mutation(api.ingestion.keepOutOfBrain, { itemId: pd });
    await admin.mutation(api.ingestion.sendBackToReview, { ids: [pd] });
    expect(await admin.mutation(api.ingestion.reopenBrainCheck, { ids: [pd] })).toEqual({
      reopened: [],
      refused: [{ id: pd, reason: "not_approved" }],
    });
  });
});

async function stageYear(t: T, n: number, initials: string, year: number): Promise<Id<"ingestionItems">> {
  const path = `Cedarline Systems/${year} - Mar 31/Submitted/${String(n).padStart(2, "0")} CedarlineSystems ${year}-03-31 T2.${initials}.PN ColdChainSensorDrift${n}.docx`;
  const segments = path.split("/");
  const name = segments.pop()!;
  const meta = classify(segments.join("/"), name);
  const driveItemId = `drive-${path}`;
  await t.mutation(internal.ingestion.upsertDiscoveredItem, {
    driveItemId,
    path,
    name,
    clientName: meta.clientName,
    fiscalYearLabel: meta.fiscalYearLabel,
    fiscalYear: meta.fiscalYear,
    docKind: meta.docKind,
    size: 2048,
    lastModifiedAt: 1_700_000_000_000,
    contentHash: `bytes-${path}`,
    pairGroupKey: meta.pairGroupKey,
  });
  const row = (await t.run((ctx) =>
    ctx.db.query("ingestionItems").withIndex("by_driveItemId", (q) => q.eq("driveItemId", driveItemId)).unique()
  ))!;
  const text = pdText(n);
  const { storageId, textStorageId } = await t.run(async (ctx) => ({
    storageId: await ctx.storage.store(new Blob(["original bytes"])),
    textStorageId: await ctx.storage.store(new Blob([text], { type: "text/plain" })),
  }));
  await t.mutation(internal.ingestion.markItemProcessed, { itemId: row._id, storageId, text, textStorageId, documentScienceCode: "2.02.09" });
  return row._id;
}

/** Every page of one part of the Brain check, read `numItems` at a time. */
async function readPart(admin: Admin, part: "recent" | "rest" | undefined, recentFromYear: number, numItems = 25) {
  const ids: Id<"ingestionItems">[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 50; pages += 1) {
    const result: { page: Array<{ _id: Id<"ingestionItems"> }>; isDone: boolean; continueCursor: string } = await admin.query(
      api.ingestion.brainCheckFiles,
      { paginationOpts: { cursor, numItems }, ...(part ? { part } : {}), recentFromYear }
    );
    ids.push(...result.page.map((row) => row._id));
    if (result.isDone) break;
    cursor = result.continueCursor;
  }
  return ids;
}

describe("the Brain check order (owner, 2026-11-18)", () => {
  // The page still sends the first recent year; the server stores the split by its own clock.
  const FROM = 2024;
  const NOW = Date.UTC(2026, 10, 18, 12);

  async function seedOrder() {
    vi.setSystemTime(NOW);
    const s = await setup();
    const { t, admin, tracyId } = s;
    const files = {
      r1: await stageYear(t, 1, "DW", 2025),
      r2: await stageYear(t, 2, "KT", 2026),
      r3: await stageYear(t, 3, "TL", 2024),
      o1: await stageYear(t, 4, "DW", 2022),
      o2: await stageYear(t, 5, "TL", 2019),
      o3: await stageYear(t, 6, "KT", 2022),
      o4: await stageYear(t, 7, "DW", 2019),
    };
    // Tracy 1, KT 0.4, DW none (0.7).
    await admin.mutation(api.users.setWriterWeight, { userId: tracyId, weight: 1 });
    await admin.mutation(api.users.setWriterWeight, { writerId: (await item(t, files.o3)).writerId!, weight: 0.4 });
    await settle(t);
    await approve(t, admin, Object.values(files));
    return { ...s, files };
  }

  it("lists the last three fiscal years first, newest first, then the rest by highest writer weight, then newest year", async () => {
    const { admin, files } = await seedOrder();
    expect(await readPart(admin, "recent", FROM)).toEqual([files.r2, files.r1, files.r3]);
    expect(await readPart(admin, "rest", FROM)).toEqual([files.o2, files.o1, files.o4, files.o3]);
    // A page at a time: nothing twice, nothing missed.
    const paged = [...(await readPart(admin, "recent", FROM, 1)), ...(await readPart(admin, "rest", FROM, 1))];
    expect(new Set(paged).size).toBe(7);
    expect(paged).toEqual([files.r2, files.r1, files.r3, files.o2, files.o1, files.o4, files.o3]);
    // Without a part: company by company, then year, as before.
    expect(await readPart(admin, undefined, FROM)).toEqual([files.o2, files.o4, files.o1, files.o3, files.r3, files.r1, files.r2]);
  });

  it("moves a waiting PD when its writer's weight changes, and puts a kept out PD back at its place", async () => {
    const { t, admin, files } = await seedOrder();
    const kt = (await item(t, files.o3)).writerId!;
    await admin.mutation(api.users.setWriterWeight, { writerId: kt, weight: 1 });
    await settle(t);
    // KT and Tracy at 1: the newer year first.
    expect(await readPart(admin, "rest", FROM)).toEqual([files.o3, files.o2, files.o1, files.o4]);

    await admin.mutation(api.ingestion.keepOutOfBrain, { itemId: files.o1 });
    expect((await item(t, files.o1)).brainCheckWriterRank).toBeUndefined();
    expect(await readPart(admin, "rest", FROM)).toEqual([files.o3, files.o2, files.o4]);
    await admin.mutation(api.ingestion.reopenBrainCheck, { ids: [files.o1] });
    expect(await readPart(admin, "rest", FROM)).toEqual([files.o3, files.o2, files.o1, files.o4]);
  });

  it("stores the split on the file only while it waits; a PD waiting from before it is in the first part until the rerank run", async () => {
    const { t, admin, files } = await seedOrder();
    expect(await item(t, files.o2)).toMatchObject({ brainCheckYearRank: -2019, brainCheckWriterRank: -1000 });
    expect(await item(t, files.o1)).toMatchObject({ brainCheckYearRank: -2022, brainCheckWriterRank: -700 });
    const recentRow = await item(t, files.r1);
    expect([recentRow.brainCheckYearRank, recentRow.brainCheckWriterRank]).toEqual([-2025, undefined]);
    // A PD waiting from before the order existed: listed once, first in the first part.
    await t.run((ctx) => ctx.db.patch(files.o1, { brainCheckYearRank: undefined, brainCheckWriterRank: undefined }));
    expect(await readPart(admin, "recent", FROM)).toEqual([files.o1, files.r2, files.r1, files.r3]);
    expect(await readPart(admin, "rest", FROM)).toEqual([files.o2, files.o4, files.o3]);
    expect(await t.mutation(internal.ingestion.rerankBrainCheck, {})).toEqual({ moved: 1, done: true });
    expect(await readPart(admin, "recent", FROM)).toEqual([files.r2, files.r1, files.r3]);
    expect(await readPart(admin, "rest", FROM)).toEqual([files.o2, files.o1, files.o4, files.o3]);
    // Added to the Brain: no place in the order any more.
    await inBrain(t, admin, files.r2);
    const added = await item(t, files.r2);
    expect([added.brainCheckYearRank, added.brainCheckWriterRank]).toEqual([undefined, undefined]);
    // Run again: nothing to move.
    expect(await t.mutation(internal.ingestion.rerankBrainCheck, {})).toEqual({ moved: 0, done: true });
  });

  it("puts a PD with no fiscal year last within its writer in the rest (review P3-4)", async () => {
    const { t, admin, files } = await seedOrder();
    await t.run((ctx) => ctx.db.patch(files.o1, { fiscalYearEnd: undefined, fiscalYear: undefined }));
    await t.mutation(internal.ingestion.rerankBrainCheck, {});
    expect(await item(t, files.o1)).toMatchObject({ brainCheckYearRank: 0, brainCheckWriterRank: -700 });
    // DW's 2019 PD, then DW's PD with no year, then KT.
    expect(await readPart(admin, "rest", FROM)).toEqual([files.o2, files.o4, files.o1, files.o3]);
    expect(await readPart(admin, "recent", FROM)).not.toContain(files.o1);
  });

  it("moves last year's oldest recent year to the rest at New Year, through the rerank the cron runs", async () => {
    const { t, admin, files } = await seedOrder();
    vi.setSystemTime(Date.UTC(2027, 0, 1, 0, 10));
    await t.mutation(internal.ingestion.rerankBrainCheck, {});
    expect(await readPart(admin, "recent", 2025)).toEqual([files.r2, files.r1]);
    // FY2024 is no longer one of the last three: Tracy's, at 1, leads the rest.
    expect(await readPart(admin, "rest", 2025)).toEqual([files.r3, files.o2, files.o1, files.o4, files.o3]);
  });

  it("reads the rest straight past hundreds of recent PDs: every page returns what it reads, at most 25 (review P3-3)", async () => {
    const { t, admin, files } = await seedOrder();
    // 300 more recent PDs of DW's, the same weight as the older DW PDs.
    const dw = (await item(t, files.o1)).writerId!;
    await t.run(async (ctx) => {
      for (let n = 0; n < 300; n += 1) {
        await ctx.db.insert("ingestionItems", {
          driveItemId: `drive-volume-${n}`,
          path: `Cedarline Systems/2026 - Mar 31/Submitted/v${n}.docx`,
          name: `v${n}.docx`,
          clientName: "Cedarline Systems",
          docKind: "pd",
          category: "final_pd",
          size: 1,
          lastModifiedAt: 1,
          contentHash: `bytes-volume-${n}`,
          status: "approved",
          pairGroupKey: `cedarline systems::2026::${n}`,
          fiscalYearEnd: Date.UTC(2026, 2, 31),
          writerId: dw,
          brainCheck: "waiting",
          updatedAt: 1,
        });
      }
    });
    for (let guard = 0; guard < 10; guard += 1) {
      if ((await t.mutation(internal.ingestion.rerankBrainCheck, {})).done) break;
    }
    await settle(t);
    // One call reaches every older PD and says it is done.
    const rest = await admin.query(api.ingestion.brainCheckFiles, { paginationOpts: { cursor: null, numItems: 25 }, part: "rest", recentFromYear: FROM });
    expect(rest.page.map((row) => row._id)).toEqual([files.o2, files.o1, files.o4, files.o3]);
    expect(rest.isDone).toBe(true);
    // The recent part comes 25 at a time, however many are asked for, and never an older PD.
    const first = await admin.query(api.ingestion.brainCheckFiles, { paginationOpts: { cursor: null, numItems: 1000 }, part: "recent", recentFromYear: FROM });
    expect(first.page).toHaveLength(25);
    const recent = await readPart(admin, "recent", FROM);
    expect(recent).toHaveLength(303);
    expect(recent.some((id) => [files.o1, files.o2, files.o3, files.o4].includes(id))).toBe(false);
  });

  it("does not need the page's year, and stays Admin only", async () => {
    const { admin, manager, files } = await seedOrder();
    for (const recentFromYear of [1.5, 10_000, -3, 2020]) {
      const page = await admin.query(api.ingestion.brainCheckFiles, { paginationOpts: { cursor: null, numItems: 25 }, part: "recent", recentFromYear });
      expect(page.page.map((row) => row._id), `${recentFromYear}`).toEqual([files.r2, files.r1, files.r3]);
    }
    expect(await manager.query(api.ingestion.brainCheckFiles, { paginationOpts: { cursor: null, numItems: 25 }, part: "rest" })).toEqual({
      page: [],
      isDone: true,
      continueCursor: "",
    });
  });

  it("lets a true T0 final supersede a revoked draft Brain source and re-home an active draft-linked source with identical text", async () => {
    const { t, admin, tracyId } = await setup();
    const stageWithName = async (path: string, hash: string, text: string) => {
      const segments = path.split("/");
      const name = segments.pop()!;
      const meta = classify(segments.join("/"), name);
      const driveItemId = `drive-${path}`;
      await t.mutation(internal.ingestion.upsertDiscoveredItem, {
        driveItemId,
        path,
        name,
        clientName: meta.clientName,
        fiscalYearLabel: meta.fiscalYearLabel,
        fiscalYear: meta.fiscalYear,
        docKind: meta.docKind,
        size: 2048,
        lastModifiedAt: 1_700_000_000_000,
        contentHash: hash,
        pairGroupKey: meta.pairGroupKey,
      });
      const row = await t.run((ctx) =>
        ctx.db.query("ingestionItems").withIndex("by_driveItemId", (q) => q.eq("driveItemId", driveItemId)).unique()
      );
      const { storageId, textStorageId } = await t.run(async (ctx) => ({
        storageId: await ctx.storage.store(new Blob([hash])),
        textStorageId: await ctx.storage.store(new Blob([text], { type: "text/plain" })),
      }));
      await t.mutation(internal.ingestion.markItemProcessed, {
        itemId: row!._id,
        storageId,
        text,
        textStorageId,
        documentScienceCode: "2.02.09",
      });
      return row!._id;
    };

    // 1. Active promoted R2 draft (different writer & weight) enters Brain first;
    // later T0 final with identical text re-homes the source and refreshes writerName/writerTier.
    const text9 = pdText(9);
    const r2Id = await stageWithName(
      `${FY}/In Review/09 CedarlineSystems 2025-03-31 R2.DW.PN ColdChainSensorDrift9.docx`,
      "bytes-r2-9",
      text9
    );
    await admin.mutation(api.ingestion.setSheetLabels, {
      ids: [r2Id],
      patch: { category: "final_pd", promotedFromDraft: true },
    });
    const draftSourceId = await inBrain(t, admin, r2Id);
    expect(await t.run((ctx) => ctx.db.get(draftSourceId))).toMatchObject({
      importItemId: r2Id,
      writerName: "DW",
      writerTier: 0.7,
    });

    const t0Id = await stageWithName(
      `${FY}/Submitted/09 CedarlineSystems 2025-03-31 T0.TL.PN ColdChainSensorDrift9.docx`,
      "bytes-t0-9",
      text9
    );
    await admin.mutation(api.users.setWriterWeight, { userId: tracyId, weight: 1 });
    await settle(t);
    const embedsBeforeRehome = enqueue.mock.calls.length;
    const rehomedSourceId = await inBrain(t, admin, t0Id);
    expect(rehomedSourceId).toBe(draftSourceId);
    expect(await t.run((ctx) => ctx.db.get(rehomedSourceId))).toMatchObject({
      importItemId: t0Id,
      writerName: "Tracy Lindqvist",
      writerTier: 1,
    });
    const rehomeAudits = await t.run((ctx) => ctx.db.query("brainAuditLog").collect());
    expect(
      rehomeAudits.some(
        (a) =>
          a.sourceId === rehomedSourceId &&
          a.action === "relabel" &&
          Boolean(a.reason?.includes("Final PD replaced promoted draft source"))
      )
    ).toBe(true);
    expect(enqueue.mock.calls.length).toBeGreaterThan(embedsBeforeRehome);

    // 2. Revoked draft source is superseded cleanly when a true T0 final arrives with the same text.
    const text10 = pdText(10);
    const r1Id = await stageWithName(
      `${FY}/In Review/10 CedarlineSystems 2025-03-31 R1.TL.PN ColdChainSensorDrift10.docx`,
      "bytes-r1-10",
      text10
    );
    await admin.mutation(api.ingestion.setSheetLabels, {
      ids: [r1Id],
      patch: { category: "final_pd", promotedFromDraft: true },
    });
    const revokedDraftSourceId = await inBrain(t, admin, r1Id);
    await t.run((ctx) => ctx.db.patch(revokedDraftSourceId, { status: "revoked" }));

    const t0TenId = await stageWithName(
      `${FY}/Submitted/10 CedarlineSystems 2025-03-31 T0.TL.PN ColdChainSensorDrift10.docx`,
      "bytes-t0-10",
      text10
    );
    const freshSourceId = await inBrain(t, admin, t0TenId);
    expect(freshSourceId).not.toBe(revokedDraftSourceId);
    expect((await t.run((ctx) => ctx.db.get(freshSourceId)))?.status).toBe("approved");
    expect((await t.run((ctx) => ctx.db.get(freshSourceId)))?.importItemId).toBe(t0TenId);
  });
});
