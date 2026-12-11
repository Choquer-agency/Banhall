import {
  query,
  mutation,
  action,
  internalAction,
  internalMutation,
  internalQuery,
  env,
  type ActionCtx,
  type QueryCtx,
  type MutationCtx,
} from "./_generated/server";
import { v, type Infer } from "convex/values";
import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import {
  contentHash as brainContentHash,
  findImportMatch,
  importSource,
  isDraftImportItem,
  recordOldPageCopy,
  relabelImportedSource,
  revokeBrainSourceRow,
} from "./brain";
import { patchBrainSource } from "./ai/brain/rag";
import {
  addImportedCompanyFile,
  linkKeyProjectsPage,
  removeImportedCompanyFile,
  updateImportedCompanyFileLabels,
} from "./companyFiles";
import { hasReadText as hasServerReadText } from "./lib/serverReading";
import { getCurrentUserOrNull } from "./lib/auth";
import { domainError } from "./lib/contracts";
import { graphConfiguration } from "./lib/providerConfig";
import { chatDisplayName } from "./lib/chatAuthors";
import { deleteStorageIfUnreferenced, FRESH_UPLOAD_MS, isStorageReferenced, uploadClaimFor } from "./lib/storage";
import {
  contextCompanyName,
  contextPath,
  extensionOf,
  INGEST_EXTENSIONS,
  isJunkPath,
  labelsForItemPath,
  maxFileBytesFor,
  sanitizeRelPath,
  uploadUpsertFields,
  type ImportContext,
  type IngestionCategory,
} from "./lib/ingestionClassify";
import { parsePdFilename } from "../shared/pdFilename";
import {
  changedFields,
  definedFields,
  fieldsForLabels,
  followsRememberedWriter,
  hasReadText,
  IMPORT_TEXT_CUT_NOTE,
  isBeingRead,
  labelPatchFields,
  initialsReviewerFields,
  initialsReviewerStep,
  initialsWriterFields,
  initialsWriterStep,
  followsRememberedReviewer,
  pickReviewerFields,
  reviewerBeforePickFields,
  reviewerSetByPerson,
  takesInitialsReviewer,
  mergeEditedLabels,
  pairGroupsTouched,
  pathFieldsFor,
  pickWriterFields,
  previewScienceCode,
  settleItem,
  sheetTabForStatus,
  takesInitialsWriter,
  writerBeforePickFields,
  writerInitialsKey,
  writerSetByPerson,
  type IngestionItemFields,
} from "./lib/ingestionSheet";
import {
  deleteIngestionItemText,
  readIngestionItemText,
  writeIngestionItemText,
} from "./lib/ingestionItemTexts";
import {
  adjustWriterFiles,
  choiceForUndo,
  confirmDocumentName,
  forgetWriterMatches,
  isLoginMember,
  linkedWriterOf,
  listTeamRoster,
  liveWriter,
  membersWithInitials,
  nameReviewerFromDocument,
  nameWriterFromDocument,
  pickedWriter,
  userDisplayLabel,
  writerForChoice,
  writerForInitials,
  writerForUser,
  writerLabel,
  writerLabelFor,
  writerOfUser,
  writerPick,
} from "./lib/teamRoster";
import {
  addShare,
  adjustImportCompanyCounts,
  adjustImportFinalPdCounts,
  countShareOf,
  emptyImportCounts,
  collapseFinalPdTotalRows,
  FINAL_PD_TOTAL_KEY,
  finalPdCountRow,
  finalPdShareOf,
  importCompanyRow,
  NO_COMPANY_KEY,
  NO_FISCAL_YEAR,
  NO_WRITER_KEY,
  UNSORTED_WRITER_KEY,
  writeImportCompany,
} from "./lib/importCompanyCounts";
import {
  approveRefusalValidator,
  batchResultValidator,
  checkReasonValidator,
  documentClientNameValidator,
  editableLabelValidator,
  importCategoryCountsValidator,
  importCountsValidator,
  ingestionCategoryValidator,
  pdVersionCodeValidator,
  scienceCodeSourceValidator,
  sheetLabelPatchValidator,
  sheetTabValidator,
  writerChoiceValidator,
  writerNameSourceValidator,
  type EditableLabel,
} from "./lib/ingestionSheetValidators";
import {
  activeClientAfterMerges,
  activeClientForKey,
  companyIdentityNames,
  companyOtherNames,
  dashboardCompanyForKey,
  liveCompanyProjects,
  mergedClientForKey,
} from "./lib/clients";
import { CLIENT_DIRECTORY_BOUND, projectIndustry } from "./clients";
import {
  buildImportBrainCopy,
  domainStem,
  findIdentityLeak,
  IMPORT_BRAIN_NOT_COVERED,
  IMPORT_BRAIN_REFUSALS,
  type ImportBrainCopyResult,
  websiteHost,
} from "./lib/importBrainCopy";
import { dashboardCompanyKey, normalizeDashboardText } from "../shared/dashboardProjection";
import { normalizeCraScienceCode } from "../shared/craScienceCodes";
import { firmNames } from "./lib/firmNames";
import { cleanDocumentWriterNames, writerNamesFromText } from "../shared/writerNameFromText";
import {
  cleanDocumentClientNames,
  clientNamesFromSectionC,
  type DocumentClientName,
} from "../shared/pdSectionC";
import { industrySlug } from "../shared/industries";
import { clientNamesLookAlike } from "../shared/clientNames";
import { brainCheckWriterRank, storedWriterWeight, writerWeight } from "../shared/writerWeight";
import {
  APPROVAL_STALE_MS,
  approvedEditApplies,
  approveRefusalFor,
  canDelete,
  canPutBack,
  craReviewedApplies,
  DELETED_IN_ONEDRIVE_NOTE,
  deletedReasonFor,
  INITIALS_RULE,
  labelApplies,
  looksLikeEmail,
  reviewerApplies,
  savedInitials,
  type BatchSkipReason,
} from "../shared/importSheetRules";

// ─── OneDrive corpus ingestion staging (BNH-17) ─────────────────────────────
// Human-in-the-loop bridge between the client's OneDrive and The Brain.
// Two feeders — the Graph delta sync (convex/ingestionSync.ts, Path A) and
// the local crawler upload endpoint (convex/http.ts, Path B) — stage files
// here; the admin reviews them at /admin/ingestion and each approval creates
// an approved brainSources row (which schedules its embedding). Nothing is
// ever auto-ingested — same gate as the rest of the Brain.

const SYNC_STATE_KEY = "onedrive";
// Statuses that participate in pair math / can still be acted on.
const LIVE_STATUSES = new Set(["discovered", "fetched", "pending_review", "approved"]);

async function assertAdmin(ctx: QueryCtx | MutationCtx): Promise<Id<"users">> {
  const user = await getCurrentUserOrNull(ctx);
  if (!user || user.isAnonymous === true) throw new Error("Not authenticated");
  if (user.role !== "admin") throw new Error("Admin only");
  return user._id;
}

async function adminOrNull(ctx: QueryCtx): Promise<string | null> {
  const user = await getCurrentUserOrNull(ctx);
  return user?.role === "admin" && user.isAnonymous !== true ? user._id : null;
}

// ─── Writing an ingestion item (Import sheet, phase 2) ──────────────────────
// Every insert and patch of an ingestionItems row goes through insertItem or
// patchItem. They settle the row (convex/lib/ingestionSheet.ts: docKind
// follows category, companyKey follows clientName, fiscalYear follows
// fiscalYearEnd, pairGroupKey follows companyKey and fiscalYear, and the
// sheet fields follow the rest), then move the row's share between the
// company bands and, for a final PD, the progress counts
// (convex/lib/importCompanyCounts.ts). The only other writes to
// these rows are recomputePairGroup (pairStatus and updatedAt), porting
// (convex/ingestionPort.ts, the ported* fields) and project erasure
// (convex/projects.ts, which clears the ported* fields): none of them writes
// a field the sheet fields or the counts are worked out from.

/**
 * A settled row with the writer its initials give (2026-11-12; since
 * 2026-11-16 the freeze rule, convex/lib/ingestionSheet.ts
 * initialsWriterStep): a file that follows its initials takes a person's
 * pick for them if there is one; otherwise the check (convex/lib/teamRoster.ts
 * writerForInitials) fills its writer only while it has none, or when its
 * initials changed. A file that has a writer from the check keeps it, so
 * editing a file (its science code, its year) never re-runs the match.
 * `previousInitials` are the row's initials before this write (a patch).
 * The lookup may make a writer; it reads only indexes. Then a past writer
 * the check made may take its name from the file's PD text (withDocumentName).
 */
async function settleWithWriter(
  ctx: MutationCtx,
  row: IngestionItemFields,
  previousInitials?: string | null,
  previousReviewerInitials?: string | null,
  itemId?: Id<"ingestionItems">
): Promise<IngestionItemFields> {
  const withWriter = await settleInitialsWriter(ctx, row, previousInitials);
  const settled = await settleInitialsReviewer(ctx, withWriter, previousReviewerInitials);
  return await withDocumentName(ctx, { ...settled, ...(await previewWriterNames(ctx, settled, itemId)) });
}

/**
 * The row with the reviewer its reviewer initials give (2026-11-17): the
 * writer's steps (initialsReviewerStep), with the same pick and the same
 * check (writerForInitials), so "PN" is one person whether PN wrote a PD or
 * reviewed it. A missing reviewer is never a check reason.
 */
async function settleInitialsReviewer(
  ctx: MutationCtx,
  settled: IngestionItemFields,
  previousInitials?: string | null
): Promise<IngestionItemFields> {
  const initials = writerInitialsKey(settled.reviewerInitials);
  const initialsChanged = previousInitials !== undefined && writerInitialsKey(previousInitials) !== initials;
  const pick = initials === null ? null : await pickedWriter(ctx, initials);
  const step = initialsReviewerStep(settled, { hasPick: pick !== null, initialsChanged });
  let fields: Partial<IngestionItemFields> | null = null;
  if (step === "clear") fields = initialsReviewerFields(null, "initials");
  else if (step === "pick") fields = pickReviewerFields(settled, pick!, initialsChanged);
  else if (step === "fill") {
    const before = reviewerBeforePickFields(settled, initialsChanged);
    fields =
      before && (await liveWriter(ctx, before.reviewerId))
        ? before
        : initialsReviewerFields(await writerForInitials(ctx, initials!), "initials");
  }
  if (fields === null) return settled;
  const changed = Object.keys(changedFields(settled, { ...settled, ...fields })).length > 0;
  return changed ? settleItem({ ...settled, ...fields }) : settled;
}

/**
 * The writer names of a file that needs them (needsDocumentWriterNames)
 * and has no full text in storage, only its preview (a row read long ago):
 * read from the preview here, as previewScienceCode does for the science
 * code; {} otherwise. A file with full text in storage has it read in an
 * action (scheduleNamesRead).
 */
async function previewWriterNames(
  ctx: MutationCtx,
  row: IngestionItemFields,
  itemId?: Id<"ingestionItems">
): Promise<Partial<IngestionItemFields>> {
  if (row.textStorageId !== undefined || !needsDocumentWriterNames(row)) return {};
  const preview =
    row.text ?? (itemId ? await readIngestionItemText(ctx, { _id: itemId, text: undefined }) : undefined);
  return { documentWriterNames: writerNamesFromText(preview ?? "") };
}

/**
 * Dual-read wrapper around previewScienceCode: only looks up the companion
 * ingestionItemTexts row when the settled item is a final PD without a
 * science code and has no legacy inline text.
 */
async function previewScienceCodeForItem(
  ctx: MutationCtx,
  itemId: Id<"ingestionItems">,
  settled: IngestionItemFields
): Promise<Partial<IngestionItemFields>> {
  if (settled.text !== undefined) return previewScienceCode(settled);
  if (
    settled.category !== "final_pd" ||
    settled.scienceCode !== undefined ||
    settled.scienceCodeSource === "person" ||
    (settled.editedLabels ?? []).includes("scienceCode")
  ) {
    return {};
  }
  const preview = await readIngestionItemText(ctx, { _id: itemId, text: undefined });
  if (preview === undefined) return {};
  return previewScienceCode({ ...settled, text: preview });
}

/**
 * A settled row after its writer may have taken a name from the row's PD
 * text (2026-11-16, convex/lib/teamRoster.ts nameWriterFromDocument), in
 * whichever order the text was read and the writer set. When the writer's
 * name changed, this row stores its new label (an approved one keeps the
 * name it was approved with) and the writer's other files on To review and
 * Deleted are written again in scheduled pages (refreshWriterFiles), as
 * after an Admin's rename.
 */
async function withDocumentName(ctx: MutationCtx, settled: IngestionItemFields): Promise<IngestionItemFields> {
  let next = settled;
  const named = await nameWriterFromDocument(ctx, next);
  if (named !== null) {
    await ctx.scheduler.runAfter(0, internal.ingestion.refreshWriterFiles, { writerId: named.writerId, tab: "review", cursor: null });
    if (next.status !== "approved" && next.writerName !== undefined) {
      next = settleItem({ ...next, writerName: named.label });
    }
  }
  const namedReviewer = await nameReviewerFromDocument(ctx, next);
  if (namedReviewer !== null) {
    await ctx.scheduler.runAfter(0, internal.ingestion.refreshWriterFiles, { writerId: namedReviewer.writerId, tab: "review", cursor: null });
  }
  return next;
}

/** settleWithWriter's first step: the row settled with the writer its initials give. */
async function settleInitialsWriter(
  ctx: MutationCtx,
  row: IngestionItemFields,
  previousInitials?: string | null
): Promise<IngestionItemFields> {
  const settled = settleItem(row);
  const initials = writerInitialsKey(settled.writerInitials);
  const initialsChanged = previousInitials !== undefined && writerInitialsKey(previousInitials) !== initials;
  const pick = initials === null ? null : await pickedWriter(ctx, initials);
  const step = initialsWriterStep(settled, { hasPick: pick !== null, initialsChanged });
  let fields: Partial<IngestionItemFields> | null = null;
  if (step === "clear") fields = initialsWriterFields(null, "initials");
  else if (step === "pick") fields = pickWriterFields(settled, pick!, initialsChanged);
  else if (step === "fill") {
    // A pick's Undo: back to exactly the writer the file had before it
    // (never removed while a file remembers it); else the check.
    const before = writerBeforePickFields(settled, initialsChanged);
    fields =
      before && (await liveWriter(ctx, before.writerId))
        ? before
        : initialsWriterFields(await writerForInitials(ctx, initials!), "initials");
  }
  if (fields === null) return settled;
  const changed = Object.keys(changedFields(settled, { ...settled, ...fields })).length > 0;
  return changed ? settleItem({ ...settled, ...fields }) : settled;
}

/** Insert an ingestion item: the one place rows are created. */
/**
 * The first of the last three fiscal years by the server's clock (this
 * year in UTC, minus 2): a PD of that year or later is "recent" in the
 * Brain check (owner, 2026-11-18).
 */
export function brainCheckRecentFromYear(now: number = Date.now()): number {
  return new Date(now).getUTCFullYear() - 2;
}

/**
 * A settled row with its Brain check order (2026-11-18 (second)): while it
 * waits for its Brain check, its year rank (minus the fiscal year; 0 for no
 * fiscal year, so it comes last within its writer) and, only when it is not
 * of the last three fiscal years, its writer rank (minus the writer's
 * weight times 1000, read from the writer row it has now). A recent PD has
 * no writer rank: that is what puts it in the Brain check's first part
 * (review 48, P3-3, P3-4). Otherwise neither. One write path, like the
 * counts, so every way a file starts or stops waiting, or changes writer,
 * year or weight while it waits, keeps its place right; the New Year cron
 * (rerankBrainCheck) moves PDs whose year stopped being recent.
 */
async function withBrainCheckOrder(ctx: MutationCtx, fields: IngestionItemFields): Promise<IngestionItemFields> {
  if (fields.brainCheck !== "waiting") {
    return { ...fields, brainCheckYearRank: undefined, brainCheckWriterRank: undefined };
  }
  const year = fields.fiscalYear;
  const recent = year !== undefined && year >= brainCheckRecentFromYear();
  const writer = !recent && fields.writerId ? await ctx.db.get(fields.writerId) : null;
  return {
    ...fields,
    brainCheckYearRank: year !== undefined ? -year : 0,
    brainCheckWriterRank: recent ? undefined : brainCheckWriterRank(writer?.tier, writer?.staffRole),
  };
}

async function insertItem(ctx: MutationCtx, fields: IngestionItemFields): Promise<Id<"ingestionItems">> {
  const row = definedFields(await withBrainCheckOrder(ctx, await settleWithWriter(ctx, fields)));
  const id = await ctx.db.insert("ingestionItems", row);
  await adjustImportCompanyCounts(ctx, null, row);
  await adjustImportFinalPdCounts(ctx, null, row);
  await adjustWriterFiles(ctx, null, row);
  await scheduleNamesRead(ctx, null, { _id: id, _creationTime: 0, ...row });
  return id;
}

/**
 * Patch an ingestion item: settles the patched row, writes only the fields
 * that changed and keeps the company counts and the writers' file counts
 * right. With `touch`, updatedAt moves only when something else changed.
 */
async function patchItem(
  ctx: MutationCtx,
  before: Doc<"ingestionItems">,
  patch: Partial<IngestionItemFields>,
  options: { touch?: boolean } = {}
): Promise<{ after: Doc<"ingestionItems">; changed: boolean }> {
  const { _id, _creationTime, ...fields } = before;
  let settled = await withBrainCheckOrder(
    ctx,
    await settleWithWriter(ctx, { ...fields, ...patch }, before.writerInitials ?? null, before.reviewerInitials ?? null, _id)
  );
  let changes = changedFields(fields, settled);
  const changed = Object.keys(changes).length > 0;
  if (changed && options.touch) {
    settled = { ...settled, updatedAt: Date.now() };
    changes = { ...changes, updatedAt: settled.updatedAt };
  }
  if (changed) await ctx.db.patch(_id, changes);
  const after = { _id, _creationTime, ...definedFields(settled) } as Doc<"ingestionItems">;
  await adjustImportCompanyCounts(ctx, before, after);
  await adjustImportFinalPdCounts(ctx, before, after);
  await adjustWriterFiles(ctx, before, after);
  await scheduleNamesRead(ctx, before, after);
  return { after, changed };
}

/**
 * Groups one recomputePairs run recomputes before it schedules itself for the
 * rest. A group read takes up to 300 whole rows, each about 10 KB with its
 * text preview, so two groups stay far under a transaction's read limit.
 */
const PAIR_GROUPS_PER_RUN = 2;

/**
 * Recompute pairing for the groups a write touched. A write to one row passes
 * `oneRow`: its current group (the first key) is recomputed in the same
 * mutation, as main did, and the group it left is scheduled. Writes to many
 * rows schedule every group, so no mutation reads more than one group on top
 * of its own rows.
 */
async function recomputeGroups(ctx: MutationCtx, groupKeys: Iterable<string>, oneRow: boolean) {
  const keys = [...new Set(groupKeys)];
  const now = oneRow ? keys.slice(0, 1) : [];
  for (const key of now) await recomputePairGroup(ctx, key);
  const later = keys.slice(now.length);
  if (later.length > 0) {
    await ctx.scheduler.runAfter(0, internal.ingestion.recomputePairs, { groupKeys: later });
  }
}

const ONE_ROW = true;
const MANY_ROWS = false;

/** Recompute pairStatus for one company and fiscal year group. It reads up to
 * 300 whole rows (each about 10 KB with its text preview), so a mutation
 * recomputes at most one group inline and recomputePairs two (recomputeGroups).
 * Non-live rows (rejected/failed) neither count nor carry a pairStatus.
 * Writes only pairStatus and updatedAt, which neither the sheet fields nor
 * the company counts read, so it patches directly. */
async function recomputePairGroup(ctx: MutationCtx, groupKey: string) {
  const items = await ctx.db
    .query("ingestionItems")
    .withIndex("by_pairGroupKey", (q) => q.eq("pairGroupKey", groupKey))
    .take(300);
  const live = items.filter((i) => LIVE_STATUSES.has(i.status));
  const livePds = live.filter((i) => i.docKind === "pd");
  const pds = livePds.length;
  const pdNumberCounts = new Map<string, number>();
  for (const pd of livePds) {
    const key = pd.pdNumber?.trim().toLowerCase() ?? "";
    pdNumberCounts.set(key, (pdNumberCounts.get(key) ?? 0) + 1);
  }
  const transcripts = live.filter((i) => i.docKind === "transcript").length;
  for (const item of items) {
    let pairStatus: Doc<"ingestionItems">["pairStatus"];
    if (!LIVE_STATUSES.has(item.status)) {
      pairStatus = undefined;
    } else if (item.docKind === "pd") {
      // Multi-project clients (e.g. Project 01 and Project 06 in the same FY)
      // are distinct projects, not ambiguous duplicates; only flag ambiguous_pd
      // when 2+ final PDs share the same pdNumber (or lack a pdNumber when pds > 1).
      const key = item.pdNumber?.trim().toLowerCase() ?? "";
      const isAmbiguous = key ? (pdNumberCounts.get(key) ?? 0) > 1 : pds > 1;
      pairStatus = isAmbiguous
        ? "ambiguous_pd"
        : transcripts > 0
          ? "paired"
          : "missing_transcript";
    } else if (item.docKind === "transcript") {
      pairStatus = pds > 0 ? "paired" : "missing_pd";
    } else {
      pairStatus = pds > 0 ? "paired" : undefined;
    }
    if (item.pairStatus !== pairStatus) {
      await ctx.db.patch(item._id, { pairStatus, updatedAt: Date.now() });
    }
  }
}

// ─── Admin dashboard queries ────────────────────────────────────────────────

export const ingestionStats = query({
  args: {},
  handler: async (ctx) => {
    if ((await adminOrNull(ctx)) === null) return null;
    const count = async (
      status: Doc<"ingestionItems">["status"]
    ): Promise<number> =>
      (
        await ctx.db
          .query("ingestionItems")
          .withIndex("by_status", (q) => q.eq("status", status))
          .take(1000)
      ).length;
    return {
      pendingReview: await count("pending_review"),
      discovered: await count("discovered"),
      fetched: await count("fetched"),
      approved: await count("approved"),
      rejected: await count("rejected"),
      failed: await count("failed"),
      deleted: await count("deleted"),
      graph: graphConfiguration(),
    };
  },
});

export const listItems = query({
  args: {
    status: v.union(
      v.literal("discovered"),
      v.literal("fetched"),
      v.literal("pending_review"),
      v.literal("approved"),
      v.literal("rejected"),
      v.literal("failed"),
      v.literal("deleted")
    ),
  },
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return null;
    const items = await ctx.db
      .query("ingestionItems")
      .withIndex("by_status", (q) => q.eq("status", args.status))
      .order("desc")
      .take(300);
    // Newest first (Aug 18 request) - the index walk is already _creationTime
    // desc; keep it rather than re-sorting into client+FY groups.
    return items;
  },
});

export const getItemText = query({
  args: { itemId: v.id("ingestionItems") },
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return null;
    const item = await ctx.db.get(args.itemId);
    if (!item) return null;
    return (await readIngestionItemText(ctx, item)) ?? null;
  },
});

/** Pairing gaps — "we need to get the transcript for this one" (Jun 19).
 * Non-live rows never carry a pairStatus, so these lists are review-relevant
 * by construction. */
export const listGaps = query({
  args: {},
  handler: async (ctx) => {
    if ((await adminOrNull(ctx)) === null) return null;
    const missingTranscript = await ctx.db
      .query("ingestionItems")
      .withIndex("by_pairStatus", (q) => q.eq("pairStatus", "missing_transcript"))
      .take(200);
    const missingPd = await ctx.db
      .query("ingestionItems")
      .withIndex("by_pairStatus", (q) => q.eq("pairStatus", "missing_pd"))
      .take(200);
    const ambiguous = await ctx.db
      .query("ingestionItems")
      .withIndex("by_pairStatus", (q) => q.eq("pairStatus", "ambiguous_pd"))
      .take(200);
    return { missingTranscript, missingPd, ambiguous };
  },
});

export const listSyncRuns = query({
  args: {},
  handler: async (ctx) => {
    if ((await adminOrNull(ctx)) === null) return null;
    return await ctx.db
      .query("oneDriveSyncRuns")
      .withIndex("by_startedAt")
      .order("desc")
      .take(20);
  },
});

// ─── Import sheet queries (2026-11-11, phase 2) ─────────────────────────────
// Admin only (null, or an empty page, for anyone else, like the queries
// above). Each returns slim rows (never the text preview) read through
// indexes and bounded.

const itemStatusValidator = v.union(
  v.literal("discovered"),
  v.literal("fetched"),
  v.literal("pending_review"),
  v.literal("approved"),
  v.literal("rejected"),
  v.literal("failed"),
  v.literal("deleted")
);

/** One file row on the sheet. */
const sheetRowFields = {
  _id: v.id("ingestionItems"),
  name: v.string(),
  category: ingestionCategoryValidator,
  // So the page can say "being read" (discovered, fetched) or "could not be read" (failed).
  status: itemStatusValidator,
  pdNumber: v.optional(v.string()),
  pdTitle: v.optional(v.string()),
  fiscalYearEnd: v.optional(v.number()),
  fiscalYearEndAssumed: v.optional(v.boolean()),
  versionCode: v.optional(pdVersionCodeValidator),
  versionNumber: v.optional(v.number()),
  // The writer's label as it is now (2026-11-16: the linked member's name,
  // else the writer's name, else its initials), or the stored name of a row
  // with no writer record.
  writerName: v.optional(v.string()),
  // 2026-11-12: "initials" when the writer came from the file name's
  // initials (no AI mark: the file name and the firm's people).
  writerNameSource: v.optional(writerNameSourceValidator),
  // 2026-11-16: the writer the file points at, and whether it has a login.
  writerId: v.optional(v.id("pdWriters")),
  writerHasLogin: v.optional(v.boolean()),
  writerInitials: v.optional(v.string()),
  reviewerInitials: v.optional(v.string()),
  // 2026-11-23: lowercase reviewer initials (e.g. ".mo") mean review is in
  // progress; client/financial initials come from 3-4 group PD names or manual
  // slot reassignment on the sheet.
  reviewerInProgress: v.optional(v.boolean()),
  clientInitials: v.optional(v.string()),
  financialInitials: v.optional(v.string()),
  initialsGroups: v.optional(v.array(v.string())),
  coWriterInitials: v.optional(v.array(v.string())),
  extraClientInitials: v.optional(v.array(v.string())),
  // 2026-11-17: the writer who reviewed the PD, its label as it is now
  // (withWriterLabels), whether it has a login, and where it came from
  // ("initials", "pick" or "person", as writerNameSource).
  reviewerId: v.optional(v.id("pdWriters")),
  reviewerName: v.optional(v.string()),
  reviewerHasLogin: v.optional(v.boolean()),
  reviewerSource: v.optional(writerNameSourceValidator),
  // 2026-11-17: an Admin marked this final PD "Reviewed by CRA" (final PDs only).
  craReviewed: v.optional(v.boolean()),
  scienceCode: v.optional(v.string()),
  scienceCodeSource: v.optional(scienceCodeSourceValidator),
  editedLabels: v.array(editableLabelValidator),
  needsCheck: v.boolean(),
  checkReasons: v.array(checkReasonValidator),
  size: v.number(),
  extractNote: v.optional(v.string()),
  error: v.optional(v.string()),
  // Why a file is on the Deleted tab (2026-11-11, phase 3b;
  // shared/importSheetRules.ts deletedReasonFor): a person deleted it in
  // Import, it was removed in OneDrive (its review note says so, even if a
  // person deleted it after), or it was rejected on the old review page.
  // "Put back" takes every kind but a file removed in OneDrive.
  deletedReason: v.optional(
    v.union(v.literal("deleted"), v.literal("removed_in_onedrive"), v.literal("rejected"))
  ),
  // New (2026-11-12): arrived in the last 24 hours. Only on To review.
  isNew: v.optional(v.boolean()),
  // 2026-11-17 (Approve on Import), approved files only: the company page
  // the file is on (absent when its company file was removed since, or it
  // was approved on the old page), and what became of it in the Brain:
  // in_brain, brain_check (waiting for a person), kept_out, or removed (an
  // Admin removed its Brain copy since). Absent: it has no Brain copy and
  // none is waiting (every file but a final PD).
  companyPage: v.optional(v.object({ key: v.string(), name: v.string() })),
  brain: v.optional(
    v.union(v.literal("in_brain"), v.literal("brain_check"), v.literal("kept_out"), v.literal("removed"))
  ),
};
const sheetRowValidator = v.object(sheetRowFields);
type SheetRow = Infer<typeof sheetRowValidator>;

function sheetRow(item: Doc<"ingestionItems">): SheetRow {
  return definedFields({
    _id: item._id,
    name: item.name,
    category: item.category ?? "unknown",
    status: item.status,
    pdNumber: item.pdNumber,
    pdTitle: item.pdTitle,
    fiscalYearEnd: item.fiscalYearEnd,
    fiscalYearEndAssumed: item.fiscalYearEndAssumed,
    versionCode: item.versionCode,
    versionNumber: item.versionNumber,
    writerName: item.writerName,
    writerNameSource: item.writerNameSource,
    writerId: item.writerId,
    writerInitials: item.writerInitials,
    reviewerInitials: item.reviewerInitials,
    reviewerInProgress: item.reviewerInProgress === true ? true : undefined,
    clientInitials: item.clientInitials,
    financialInitials: item.financialInitials,
    initialsGroups: item.initialsGroups,
    coWriterInitials: item.coWriterInitials,
    extraClientInitials: item.extraClientInitials,
    reviewerId: item.reviewerId,
    reviewerSource: item.reviewerSource,
    craReviewed: item.craReviewed === true && item.category === "final_pd" ? true : undefined,
    scienceCode: item.scienceCode,
    scienceCodeSource: item.scienceCodeSource,
    editedLabels: item.editedLabels ?? [],
    needsCheck: item.needsCheck ?? false,
    checkReasons: item.checkReasons ?? [],
    size: item.size,
    extractNote: item.extractNote,
    error: item.error,
    deletedReason: deletedReasonFor(item),
    isNew: item.isNew === true && item.sheetTab === "review" ? true : undefined,
  });
}

/**
 * Rows with their writers' labels as they are now (2026-11-16): a writer
 * renamed or linked, or a member who changed their name, shows at once on
 * every file, approved ones included, without waiting for the files to be
 * written again. Reads each writer (and its member) once; a page holds at
 * most 200 rows.
 */
async function withWriterLabels<R extends SheetRow>(ctx: QueryCtx, rows: R[]): Promise<R[]> {
  const labels = new Map<Id<"pdWriters">, { label: string; hasLogin: boolean } | null>();
  for (const row of rows) {
    for (const id of [row.writerId, row.reviewerId]) {
      if (!id || labels.has(id)) continue;
      const writer = await liveWriter(ctx, id);
      const user = writer?.userId ? await ctx.db.get(writer.userId) : null;
      labels.set(id, writer ? { label: writerLabelFor(writer, user), hasLogin: isLoginMember(user) } : null);
    }
  }
  return rows.map((row) => {
    const found = row.writerId ? labels.get(row.writerId) : null;
    const reviewer = row.reviewerId ? labels.get(row.reviewerId) : null;
    const withWriter = found ? { ...row, writerName: found.label, writerHasLogin: found.hasLogin } : row;
    // The reviewer (2026-11-17) has no stored name: a gone one shows as none.
    if (!row.reviewerId) return withWriter;
    if (!reviewer) {
      const { reviewerId: _gone, reviewerSource: _source, ...rest } = withWriter;
      return rest as R;
    }
    return { ...withWriter, reviewerName: reviewer.label, reviewerHasLogin: reviewer.hasLogin };
  });
}

/**
 * Approved rows with what each became (2026-11-17): the company page its
 * company file is on, and its Brain state, read from the company file, its
 * company and the Brain source's list card (each read once a page). Other
 * rows are returned as they are.
 */
async function withApprovedLinks<R extends SheetRow>(
  ctx: QueryCtx,
  items: readonly Doc<"ingestionItems">[],
  rows: R[]
): Promise<R[]> {
  const clients = new Map<Id<"clients">, Doc<"clients"> | null>();
  const out: R[] = [];
  for (const [index, row] of rows.entries()) {
    const item = items[index];
    if (!item || item.status !== "approved") {
      out.push(row);
      continue;
    }
    let companyPage: { key: string; name: string } | undefined;
    const file = item.companyFileId ? await ctx.db.get(item.companyFileId) : null;
    if (file) {
      if (!clients.has(file.clientId)) clients.set(file.clientId, await ctx.db.get(file.clientId));
      const client = clients.get(file.clientId);
      if (client?.status === "active") companyPage = { key: client.nameKey, name: client.name };
    }
    let brain: SheetRow["brain"];
    if (item.brainSourceId) {
      const card = await ctx.db
        .query("brainSourceCards")
        .withIndex("by_sourceId", (q) => q.eq("sourceId", item.brainSourceId!))
        .first();
      // No card: the source was removed for good on /admin/brain
      // (removeSourcePermanently leaves the file's brainSourceId).
      brain = !card || card.status === "revoked" ? "removed" : "in_brain";
    } else if (item.brainCheck === "waiting") brain = "brain_check";
    else if (item.brainCheck === "kept_out") brain = "kept_out";
    out.push(definedFields({ ...row, companyPage, brain }));
  }
  return out;
}

/** A page size the sheet may ask for, from 1 to `max`. */
function boundedPage<T extends { numItems: number }>(opts: T, max: number): T {
  const n = Number.isFinite(opts.numItems) ? Math.floor(opts.numItems) : max;
  return { ...opts, numItems: Math.min(Math.max(1, n), max) };
}

const EMPTY_PAGE = { page: [], isDone: true, continueCursor: "" };

/** Company bands read to sum the tab totals or to match a search. */
const SHEET_BAND_READ_LIMIT = 1000;
const SHEET_COMPANIES_PAGE_MAX = 100;
const SHEET_FILES_PAGE_MAX = 200;
const SHEET_SEARCH_FILES = 50;
const SHEET_SEARCH_COMPANIES = 20;

/**
 * The tab's totals, summed from the company bands: files, companies (bands
 * other than the no-company one), files that need a check, files ready
 * (no check needed and already read) and files still being read.
 * `complete` is false if there were more bands than it reads.
 */
export const sheetTotals = query({
  args: { tab: sheetTabValidator },
  returns: v.union(
    v.null(),
    v.object({
      files: v.number(),
      companies: v.number(),
      needsCheck: v.number(),
      ready: v.number(),
      beingRead: v.number(),
      // 2026-11-12: files that are New (To review only).
      newFiles: v.number(),
      // 2026-11-17: approved final PDs waiting for their Brain check (Approved only).
      brainCheck: v.number(),
      complete: v.boolean(),
    })
  ),
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return null;
    const bands = await ctx.db
      .query("importCompanies")
      .withIndex("by_sheetTab_and_companyKey", (q) => q.eq("sheetTab", args.tab))
      .take(SHEET_BAND_READ_LIMIT + 1);
    const totals = { files: 0, companies: 0, needsCheck: 0, ready: 0, beingRead: 0, newFiles: 0, brainCheck: 0 };
    for (const band of bands.slice(0, SHEET_BAND_READ_LIMIT)) {
      // A rebuild's start row has no files yet; it is not a company on the sheet.
      if (band.total <= 0) continue;
      totals.files += band.total;
      if (band.companyKey !== NO_COMPANY_KEY) totals.companies += 1;
      totals.needsCheck += band.needsCheck;
      totals.ready += band.ready;
      totals.beingRead += band.beingRead;
      totals.newFiles += band.newFiles ?? 0;
      totals.brainCheck += band.brainCheck ?? 0;
    }
    return { ...totals, complete: bands.length <= SHEET_BAND_READ_LIMIT };
  },
});

/** What the app already knows about a band's company, or null for a new one. */
const knownCompanyValidator = v.object({
  // name: an active company has this key; merge: a company merged into
  // `clientId` had it; projects: only projects have it (no company row).
  via: v.union(v.literal("name"), v.literal("merge"), v.literal("projects")),
  clientId: v.optional(v.id("clients")),
  name: v.string(),
  industry: v.optional(v.string()),
  fiscalYearEndMonth: v.optional(v.number()),
  fiscalYearEndDay: v.optional(v.number()),
});
type KnownCompany = Infer<typeof knownCompanyValidator>;

function fromClient(via: "name" | "merge", client: Doc<"clients">): KnownCompany {
  return definedFields({
    via,
    clientId: client._id,
    name: client.name,
    industry: client.industry,
    fiscalYearEndMonth: client.fiscalYearEndMonth,
    fiscalYearEndDay: client.fiscalYearEndDay,
  });
}

async function knownCompany(ctx: QueryCtx, companyKey: string): Promise<KnownCompany | null> {
  if (companyKey === NO_COMPANY_KEY) return null;
  const active = await activeClientForKey(ctx, companyKey);
  if (active) return fromClient("name", active);
  const merged = await mergedClientForKey(ctx, companyKey);
  const kept = merged ? await activeClientAfterMerges(ctx, merged) : null;
  if (kept) return fromClient("merge", kept);
  const projects = await dashboardCompanyForKey(ctx, companyKey);
  if (projects && projects.projectCount > 0) return { via: "projects", name: projects.clientName };
  return null;
}

const sheetBandValidator = v.object({
  companyKey: v.string(), // "" for files with no company yet
  displayName: v.string(),
  total: v.number(),
  needsCheck: v.number(),
  ready: v.number(),
  beingRead: v.number(),
  // 2026-11-12: the band's New files (To review only).
  newFiles: v.number(),
  // 2026-11-17: its approved final PDs waiting for a Brain check (Approved only).
  brainCheck: v.number(),
  categories: v.record(v.string(), importCategoryCountsValidator),
  company: v.union(v.null(), knownCompanyValidator),
  // A company key the app does not know yet (never true for the no-company band).
  isNew: v.boolean(),
  // A new company's industry, as a person picked it on the sheet
  // (2026-11-12, importNewCompanies): a slug from the app's industry list.
  pickedIndustry: v.optional(v.string()),
  // 2026-11-23: active Banhall clients whose name looks similar to a new
  // company band (never auto-merged; Admin chooses Move files or Keep separate).
  suggestedCompanies: v.optional(
    v.array(
      v.object({
        id: v.id("clients"),
        name: v.string(),
        companyKey: v.string(),
      })
    )
  ),
  // 2026-11-23: true when an Admin chose Keep separate on a similar-name prompt.
  confirmedDistinct: v.optional(v.boolean()),
});

/** What a person picked on the sheet for a company the app does not have yet. */
async function newCompanyPicks(ctx: QueryCtx, companyKey: string): Promise<Doc<"importNewCompanies"> | null> {
  return await ctx.db
    .query("importNewCompanies")
    .withIndex("by_companyKey", (q) => q.eq("companyKey", companyKey))
    .first();
}

// ─── Brain copy of an imported final PD (2026-11-17) ────────────────────────
// What a later Approve needs to turn an approved final PD into a scrubbed
// Brain copy (docs/product-domain.md, the 2026-11-17 Brain copy amendment).
// Nothing here writes: Approve calls `importBrainCopyFor` in its own
// mutation, passes the fields to `importSource` with `approve: true`, and
// sets the file's `brainSourceId` (retrieval's own-company check reads it).

/** The company row an import file's company key names (following merges), or null. */
async function importClientForKey(ctx: QueryCtx, companyKey: string): Promise<Doc<"clients"> | null> {
  if (companyKey === NO_COMPANY_KEY) return null;
  const active = await activeClientForKey(ctx, companyKey);
  if (active) return active;
  const merged = await mergedClientForKey(ctx, companyKey);
  return merged ? await activeClientAfterMerges(ctx, merged) : null;
}

/**
 * The Brain copy of one import file from its full text (read from storage by
 * the caller), or the plain reason it cannot have one. Reads the company and
 * every name tied to it, the industry picked for a new company, and the
 * file's writer.
 */
export async function importBrainCopyFor(
  ctx: QueryCtx,
  item: Doc<"ingestionItems">,
  fullText: string,
  alsoRemove: readonly string[] = []
): Promise<ImportBrainCopyResult> {
  const companyKey = item.companyKey;
  const company = companyKey ? await importClientForKey(ctx, companyKey) : null;
  let identity: { organizations: string[]; people: string[] } = { organizations: [], people: [] };
  if (company) {
    try {
      identity = await companyIdentityNames(ctx, company);
    } catch {
      return {
        ok: false,
        code: "names_unreadable",
        reason: IMPORT_BRAIN_REFUSALS.names_unreadable,
        logReason: IMPORT_BRAIN_REFUSALS.names_unreadable,
        notCovered: IMPORT_BRAIN_NOT_COVERED,
      };
    }
  }
  const picks = !company && companyKey ? await newCompanyPicks(ctx, companyKey) : null;
  const writer = item.writerId ? await ctx.db.get(item.writerId) : null;
  const resolvedWriterLabel = writer ? await writerLabel(ctx, writer) : null;
  const configuredFirmNames = await firmNames(ctx);
  return buildImportBrainCopy(
    {
      item,
      company,
      identity,
      newCompanyIndustry: picks?.industry,
      writer,
      writerLabel: resolvedWriterLabel,
      firmNames: configuredFirmNames,
      alsoRemove,
    },
    fullText
  );
}

const importBrainCopyResultValidator = v.union(
  v.object({
    ok: v.literal(true),
    warnings: v.array(v.string()),
    notCovered: v.string(),
    fields: v.object({
      kind: v.literal("pd_pair"),
      docType: v.literal("pd"),
      title: v.string(),
      content: v.string(),
      industry: v.string(),
      writerName: v.optional(v.string()),
      writerTier: v.number(),
      scienceCode: v.optional(v.string()),
      fiscalYear: v.optional(v.number()),
      importItemId: v.id("ingestionItems"),
      importContentHash: v.string(),
    }),
  }),
  v.object({
    ok: v.literal(false),
    code: v.union(
      v.literal("not_final_pd"),
      v.literal("draft_not_promoted"),
      v.literal("no_company"),
      v.literal("no_text"),
      v.literal("no_industry"),
      v.literal("names_unreadable"),
      v.literal("also_remove_no_word"),
      v.literal("names_left"),
      v.literal("not_found")
    ),
    reason: v.string(),
    logReason: v.string(),
    notCovered: v.string(),
  })
);

/**
 * The Brain copy an Approve would make for one import file, without making
 * it (internal: Approve's action reads the file's text from storage first).
 * Approve shows a person the scrubbed text or the reason, with a box for
 * more words to remove (`alsoRemove`, such as product names), before the
 * copy is made.
 */
export const importBrainCopyPreview = internalQuery({
  args: { itemId: v.id("ingestionItems"), text: v.string(), alsoRemove: v.optional(v.array(v.string())) },
  returns: importBrainCopyResultValidator,
  handler: async (
    ctx,
    args
  ): Promise<ImportBrainCopyResult | { ok: false; code: "not_found"; reason: string; logReason: string; notCovered: string }> => {
    const item = await ctx.db.get(args.itemId);
    if (!item) return { ok: false, code: "not_found", reason: ITEM_NOT_FOUND, logReason: ITEM_NOT_FOUND, notCovered: IMPORT_BRAIN_NOT_COVERED };
    return await importBrainCopyFor(ctx, item, args.text, args.alsoRemove ?? []);
  },
});

/**
 * A page of company bands for a tab in name order (the no-company band, key
 * "", comes first), or only those with a file that needs a check. Each band
 * carries its counts, with each category's check reasons for the section's
 * note ("9 need a writer"), what the app knows about that company (its
 * industry among it), and for a new company the industry a person picked on
 * the sheet (2026-11-12). `onlyNew` (2026-11-12, the New filter) lists only
 * the bands with New files, and wins over `onlyToCheck` (the page sends one).
 */
export const sheetCompanies = query({
  args: {
    tab: sheetTabValidator,
    onlyToCheck: v.boolean(),
    onlyNew: v.optional(v.boolean()),
    paginationOpts: paginationOptsValidator,
  },
  returns: paginationResultValidator(sheetBandValidator),
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return EMPTY_PAGE;
    const bands = args.onlyNew
      ? ctx.db
          .query("importCompanies")
          .withIndex("by_sheetTab_and_hasNew_and_companyKey", (q) => q.eq("sheetTab", args.tab).eq("hasNew", true))
      : args.onlyToCheck
      ? ctx.db
          .query("importCompanies")
          .withIndex("by_sheetTab_and_hasCheck_and_companyKey", (q) =>
            q.eq("sheetTab", args.tab).eq("hasCheck", true)
          )
      : ctx.db
          .query("importCompanies")
          .withIndex("by_sheetTab_and_companyKey", (q) => q.eq("sheetTab", args.tab));
    const result = await bands.paginate(boundedPage(args.paginationOpts, SHEET_COMPANIES_PAGE_MAX));
    let activeClientsCache: Doc<"clients">[] | null = null;
    const loadActiveClients = async () => {
      if (activeClientsCache === null) {
        activeClientsCache = await ctx.db
          .query("clients")
          .withIndex("by_status_and_nameKey", (q) => q.eq("status", "active"))
          .take(CLIENT_DIRECTORY_BOUND);
      }
      return activeClientsCache;
    };
    const page = [];
    for (const band of result.page) {
      // A rebuild's start row has no files yet (rebuildImportCompanyCounts).
      if (band.total <= 0) continue;
      const company = await knownCompany(ctx, band.companyKey);
      const isNew = band.companyKey !== NO_COMPANY_KEY && company === null;
      const picks = isNew ? await newCompanyPicks(ctx, band.companyKey) : null;
      const confirmedDistinct = picks?.confirmedDistinct === true ? true : undefined;
      let suggestedCompanies: Array<{ id: Id<"clients">; name: string; companyKey: string }> | undefined;
      if (isNew && !confirmedDistinct && band.displayName.trim()) {
        const active = await loadActiveClients();
        const matches = active
          .filter((client) => client.nameKey !== band.companyKey && clientNamesLookAlike(client.name, band.displayName))
          .slice(0, 3)
          .map((client) => ({ id: client._id, name: client.name, companyKey: client.nameKey }));
        if (matches.length > 0) suggestedCompanies = matches;
      }
      page.push(
        definedFields({
          companyKey: band.companyKey,
          displayName: band.displayName,
          total: band.total,
          needsCheck: band.needsCheck,
          ready: band.ready,
          beingRead: band.beingRead,
          newFiles: band.newFiles ?? 0,
          brainCheck: band.brainCheck ?? 0,
          categories: band.categories,
          company,
          isNew,
          pickedIndustry: picks?.industry,
          suggestedCompanies,
          confirmedDistinct,
        })
      );
    }
    return { ...result, page };
  },
});

/**
 * A page of one section's files (one tab, company and section) in sortKey
 * order, or only the ones that need a check, or (2026-11-12) only the New
 * ones. companyKey "" lists the files with no company. `category` is the
 * section: since 2026-11-12 a file still being read lists under "unknown"
 * (Not sorted yet) until it is read (ingestionItems.sheetSection).
 */
export const sheetFiles = query({
  args: {
    tab: sheetTabValidator,
    companyKey: v.string(),
    category: ingestionCategoryValidator,
    onlyToCheck: v.boolean(),
    onlyNew: v.optional(v.boolean()),
    paginationOpts: paginationOptsValidator,
  },
  returns: paginationResultValidator(sheetRowValidator),
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return EMPTY_PAGE;
    const companyKey = args.companyKey === NO_COMPANY_KEY ? undefined : args.companyKey;
    const files = args.onlyNew
      ? ctx.db
          .query("ingestionItems")
          .withIndex("by_sheetTab_companyKey_sheetSection_isNew_sortKey", (q) =>
            q
              .eq("sheetTab", args.tab)
              .eq("companyKey", companyKey)
              .eq("sheetSection", args.category)
              .eq("isNew", true)
          )
      : args.onlyToCheck
      ? ctx.db
          .query("ingestionItems")
          .withIndex("by_sheetTab_companyKey_sheetSection_needsCheck_sortKey", (q) =>
            q
              .eq("sheetTab", args.tab)
              .eq("companyKey", companyKey)
              .eq("sheetSection", args.category)
              .eq("needsCheck", true)
          )
      : ctx.db
          .query("ingestionItems")
          .withIndex("by_sheetTab_and_companyKey_and_sheetSection_and_sortKey", (q) =>
            q.eq("sheetTab", args.tab).eq("companyKey", companyKey).eq("sheetSection", args.category)
          );
    const result = await files.paginate(boundedPage(args.paginationOpts, SHEET_FILES_PAGE_MAX));
    const rows = await withWriterLabels(ctx, result.page.map(sheetRow));
    return { ...result, page: await withApprovedLinks(ctx, result.page, rows) };
  },
});

const sheetSearchRowValidator = v.object({
  ...sheetRowFields,
  companyKey: v.string(), // "" for a file with no company
  clientName: v.optional(v.string()),
});

/**
 * Up to 50 files on the tab whose name matches the text (full text search,
 * the last word matching as a prefix), and up to 20 company bands whose name
 * contains it.
 */
export const sheetSearch = query({
  args: { tab: sheetTabValidator, text: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      files: v.array(sheetSearchRowValidator),
      companies: v.array(
        v.object({
          companyKey: v.string(),
          displayName: v.string(),
          total: v.number(),
          needsCheck: v.number(),
        })
      ),
    })
  ),
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return null;
    const text = args.text.trim().slice(0, 200);
    const needle = normalizeDashboardText(text);
    if (!needle) return { files: [], companies: [] };
    const nameMatches = await ctx.db
      .query("ingestionItems")
      .withSearchIndex("search_name", (q) => q.search("name", text).eq("sheetTab", args.tab))
      .take(SHEET_SEARCH_FILES);
    const files = [...nameMatches];
    if (files.length < SHEET_SEARCH_FILES) {
      const seenIds = new Set(files.map((file) => String(file._id)));
      const scanned = await ctx.db
        .query("ingestionItems")
        .withIndex("by_sheetTab_and_companyKey_and_sheetSection_and_sortKey", (q) => q.eq("sheetTab", args.tab))
        .take(250);
      for (const file of scanned) {
        if (files.length >= SHEET_SEARCH_FILES) break;
        if (seenIds.has(String(file._id))) continue;
        const fieldsToMatch = [
          file.name,
          file.pdTitle,
          file.writerName,
          file.writerInitials,
          file.scienceCode,
          file.clientName,
        ];
        if (fieldsToMatch.some((value) => value && normalizeDashboardText(value).includes(needle))) {
          seenIds.add(String(file._id));
          files.push(file);
        }
      }
    }
    const bands = await ctx.db
      .query("importCompanies")
      .withIndex("by_sheetTab_and_companyKey", (q) => q.eq("sheetTab", args.tab))
      .take(SHEET_BAND_READ_LIMIT);
    // companyKey is the band's normalized name.
    const companies = bands
      .filter((band) => band.total > 0 && band.companyKey !== NO_COMPANY_KEY && band.companyKey.includes(needle))
      .slice(0, SHEET_SEARCH_COMPANIES)
      .map((band) => ({
        companyKey: band.companyKey,
        displayName: band.displayName,
        total: band.total,
        needsCheck: band.needsCheck,
      }));
    const rows = await withWriterLabels(
      ctx,
      files.map((file) =>
        definedFields({
          ...sheetRow(file),
          companyKey: file.companyKey ?? NO_COMPANY_KEY,
          clientName: file.clientName,
        })
      )
    );
    return { files: await withApprovedLinks(ctx, files, rows), companies };
  },
});

/**
 * Active canonical companies from `clients` matching `text` (or the top 20
 * alphabetically when `text` is empty), so the Import company picker can
 * choose existing companies even when they have no staged import band yet.
 */
export const searchCanonicalClients = query({
  args: { text: v.string() },
  returns: v.union(
    v.null(),
    v.array(
      v.object({
        companyKey: v.string(),
        displayName: v.string(),
        industry: v.optional(v.string()),
      })
    )
  ),
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return null;
    const needle = normalizeDashboardText(args.text.trim().slice(0, 200));
    const active = await ctx.db
      .query("clients")
      .withIndex("by_status_and_nameKey", (q) => q.eq("status", "active"))
      .take(CLIENT_DIRECTORY_BOUND);
    const out: Array<{ companyKey: string; displayName: string; industry?: string }> = [];
    const seen = new Set<string>();
    for (const client of active) {
      const displayName = client.name.trim();
      if (!displayName) continue;
      const companyKey = dashboardCompanyKey(displayName);
      if (!companyKey || seen.has(companyKey)) continue;
      if (needle && !companyKey.includes(needle)) {
        const formerHit = (client.formerNames ?? []).some((former) =>
          dashboardCompanyKey(former).includes(needle)
        );
        if (!formerHit) continue;
      }
      seen.add(companyKey);
      out.push(
        definedFields({
          companyKey,
          displayName,
          industry: client.industry?.trim() || undefined,
        })
      );
    }
    out.sort((a, b) => a.displayName.localeCompare(b.displayName));
    return out.slice(0, SHEET_SEARCH_COMPANIES);
  },
});

/**
 * One file's labels for the side panel, with its path, provenance, company
 * approval readiness, and original file URL when stored (Admin only).
 */
export const sheetFile = query({
  args: { id: v.id("ingestionItems") },
  returns: v.union(
    v.null(),
    v.object({
      ...sheetRowFields,
      sheetTab: v.optional(sheetTabValidator),
      companyKey: v.string(),
      clientName: v.optional(v.string()),
      fiscalYearLabel: v.optional(v.string()),
      path: v.string(),
      docKind: v.union(
        v.literal("pd"),
        v.literal("transcript"),
        v.literal("supporting"),
        v.literal("unknown")
      ),
      pairStatus: v.optional(
        v.union(
          v.literal("paired"),
          v.literal("missing_transcript"),
          v.literal("missing_pd"),
          v.literal("ambiguous_pd")
        )
      ),
      reviewNote: v.optional(v.string()),
      // When the row was first staged, which feeder/batch brought it, and who added that batch when recorded.
      addedAt: v.number(),
      addedVia: v.union(v.literal("onedrive_sync"), v.literal("folder_upload")),
      batchSource: v.optional(v.union(v.literal("page"), v.literal("uploader"), v.literal("onedrive"))),
      addedByName: v.optional(v.string()),
      approveBlock: v.optional(
        v.object({
          reason: approveRefusalValidator,
          detail: v.optional(v.string()),
        })
      ),
      company: v.optional(v.union(v.null(), knownCompanyValidator)),
      lastModifiedAt: v.number(),
      reviewedAt: v.optional(v.number()),
      hasText: v.boolean(),
      hasOriginal: v.boolean(),
      originalUrl: v.optional(v.string()),
      size: v.optional(v.number()),
      documentClientNames: v.optional(v.array(documentClientNameValidator)),
      documentClaimantName: v.optional(v.string()),
      promotedFromDraft: v.optional(v.boolean()),
      trackChangeCount: v.optional(v.number()),
      commentCount: v.optional(v.number()),
      versionChain: v.optional(
        v.object({
          siblingCount: v.number(),
          hasFinal: v.boolean(),
          finalId: v.optional(v.id("ingestionItems")),
          finalName: v.optional(v.string()),
          sameTextAsFinal: v.boolean(),
          isOrphanDraft: v.boolean(),
        })
      ),
    })
  ),
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return null;
    const item = await ctx.db.get(args.id);
    if (!item) return null;
    const [row] = await withApprovedLinks(ctx, [item], await withWriterLabels(ctx, [sheetRow(item)]));
    const originalUrl = item.storageId ? ((await ctx.storage.getUrl(item.storageId)) ?? undefined) : undefined;
    const batch = item.batchId ? await ctx.db.get(item.batchId) : null;
    const batchAddedBy = batch?.addedBy ? ((await addedByName(ctx, batch.addedBy)) ?? undefined) : undefined;
    const approveBlock = item.sheetTab === "review" ? await approveBlockForItem(ctx, item) : undefined;
    const companyKey = item.companyKey ?? NO_COMPANY_KEY;
    const company = companyKey === NO_COMPANY_KEY ? null : await knownCompany(ctx, companyKey);
    let versionChain:
      | {
          siblingCount: number;
          hasFinal: boolean;
          finalId?: Id<"ingestionItems">;
          finalName?: string;
          sameTextAsFinal: boolean;
          isOrphanDraft: boolean;
        }
      | undefined;
    const isPdCategory =
      item.category === "final_pd" || item.category === "review_copy" || item.category === "draft";
    if (isPdCategory && item.versionChainKey) {
      const chainRows = await ctx.db
        .query("ingestionItems")
        .withIndex("by_versionChainKey", (q) => q.eq("versionChainKey", item.versionChainKey!))
        .take(30);
      const live = chainRows.filter((peer) => peer.status !== "deleted" && peer.status !== "rejected");
      const siblings = live.filter((peer) => peer._id !== item._id);
      const finals = live.filter((peer) => peer.category === "final_pd");
      finals.sort((a, b) => {
        if ((a.status === "approved") !== (b.status === "approved")) {
          return a.status === "approved" ? -1 : 1;
        }
        return (b.versionNumber ?? -1) - (a.versionNumber ?? -1);
      });
      const finalPeer = finals[0];
      const hasFinal = item.category === "final_pd" || Boolean(finalPeer);
      const sameTextAsFinal =
        item.category !== "final_pd" &&
        Boolean(
          finalPeer &&
            item.extractedTextHash &&
            finalPeer.extractedTextHash &&
            item.extractedTextHash === finalPeer.extractedTextHash
        );
      const isOrphanDraft =
        (item.category === "review_copy" || item.category === "draft") &&
        !hasFinal &&
        item.status !== "deleted" &&
        item.status !== "rejected";
      versionChain = definedFields({
        siblingCount: siblings.length,
        hasFinal,
        finalId: finalPeer && finalPeer._id !== item._id ? finalPeer._id : undefined,
        finalName: finalPeer && finalPeer._id !== item._id ? finalPeer.name : undefined,
        sameTextAsFinal,
        isOrphanDraft,
      });
    }
    return definedFields({
      ...row,
      sheetTab: item.sheetTab,
      companyKey: item.companyKey ?? NO_COMPANY_KEY,
      clientName: item.clientName,
      fiscalYearLabel: item.fiscalYearLabel,
      path: item.path,
      docKind: item.docKind,
      pairStatus: item.pairStatus,
      reviewNote: item.reviewNote,
      addedAt: item._creationTime,
      // The crawler upload endpoint (convex/http.ts) keys its rows "local:<path>".
      addedVia: item.driveItemId.startsWith("local:") ? ("folder_upload" as const) : ("onedrive_sync" as const),
      batchSource: batch?.source,
      addedByName: batchAddedBy,
      approveBlock,
      company,
      lastModifiedAt: item.lastModifiedAt,
      reviewedAt: item.reviewedAt,
      hasText: hasReadText(item),
      hasOriginal: item.storageId !== undefined,
      originalUrl,
      size: item.size,
      documentClientNames: item.documentClientNames,
      documentClaimantName: item.documentClaimantName,
      promotedFromDraft: item.promotedFromDraft,
      trackChangeCount: item.trackChangeCount,
      commentCount: item.commentCount,
      versionChain,
    });
  },
});

// ─── Review actions (the human in the loop) ─────────────────────────────────

// Refusals people read (2026-11-11, phase 3b fixes: plain words, as they
// reach the Import page's toasts), shared by the single-file mutations below.
const ITEM_NOT_FOUND = "This file is no longer in Import.";
// 2026-11-17: an approved file is on its company's page (and a final PD may
// be in the Brain), so it is neither rejected nor deleted here.
const ALREADY_APPROVED = "This file is already approved, so it cannot be rejected or deleted here.";
const STILL_PROCESSING = "This file is still processing and cannot be deleted yet";
const ONLY_DELETED_RESTORE = "This file is not deleted, so there is nothing to put back.";

/**
 * 2026-11-17 (owner): the old review page's Approve is switched off. Files
 * are approved on the Import page, which puts every approved file on its
 * company's page and gives a final PD a Brain check first.
 */
export const OLD_APPROVE_OFF =
  "Approving here is switched off. Approve files on the Import page: they go on their company's page, and final PDs get a Brain check.";

/**
 * The old review page's Approve (BNH-17), switched off on 2026-11-17: it
 * refuses every call in plain words that point to the Import page, so an
 * old page or preview that still offers it changes nothing. Its arguments
 * stay as they were. Reject, delete and port to a project keep working.
 */
export const approveItem = action({
  args: {
    itemId: v.id("ingestionItems"),
    industry: v.string(),
    writerName: v.optional(v.string()),
    writerTier: v.number(),
    scienceCode: v.optional(v.string()),
  },
  handler: async (ctx): Promise<Id<"brainSources">> => {
    await ctx.runQuery(internal.ingestion.adminCheck, {});
    domainError("INVALID_STATE", OLD_APPROVE_OFF, { reason: "OLD_APPROVE_OFF" });
  },
});

/** Throws "Admin only" for anyone else; for actions, which have no database. */
export const adminCheck = internalQuery({
  args: {},
  returns: v.id("users"),
  handler: async (ctx) => await assertAdmin(ctx),
});

/**
 * Returns the deployment's upload site URL and bearer key so the Import page's
 * "Get the uploader" dialog can assemble a ready-to-run banhall-uploader.zip.
 * Admin-only and action-only (never cached in reactive query subscriptions).
 */
export const getUploaderConfig = action({
  args: {},
  returns: v.object({
    url: v.string(),
    key: v.string(),
  }),
  handler: async (ctx): Promise<{ url: string; key: string }> => {
    await ctx.runQuery(internal.ingestion.adminCheck, {});
    const key = env.INGEST_API_KEY?.trim();
    if (!key || key.length < 32) {
      domainError(
        "PROVIDER_NOT_CONFIGURED",
        "The uploader key is not configured on this deployment yet. Ask the dev team to set INGEST_API_KEY.",
      );
    }
    const url = process.env.CONVEX_SITE_URL?.trim().replace(/\/+$/, "");
    if (!url || !url.startsWith("https://")) {
      domainError(
        "PROVIDER_NOT_CONFIGURED",
        "The upload address is not configured on this deployment.",
      );
    }
    return { url, key };
  },
});

// ─── Approve on Import (2026-11-17, docs/product-domain.md) ─────────────────
// Owner rule, "as told to the client": approving a file on the Import page
// puts every approved file on its company's page; a final PD also gets a
// scrubbed Brain copy, but only after a person has read it (the Brain check
// below). Approve finds or makes the company (a new one takes the industry
// picked on the sheet), adds the company file with the Import file's own
// stored original, and marks the file approved through patchItem, so the
// company counts and pairing follow. It never makes a project, a
// previous_pd file or a lesson set. Admins only.

/** Files one approval step handles before it schedules the next step. */
const APPROVAL_STEP_FILES = 10;
/** Import files one step of a company's approval reads to find its ready files. */
const APPROVAL_LIST_PAGE = 40;
/** Refused files one approval's result lists. */
const APPROVAL_REFUSALS_LISTED = 100;

/**
 * Whether the extraction cut the Import file's text at the import's limit
 * (2026-11-17): the stored `textCut`, set by every extraction; for a row
 * read before it existed, the words finishExtraction left in its note
 * (IMPORT_TEXT_CUT_NOTE). Approval stores the answer on the row.
 */
export function importTextCut(item: Pick<Doc<"ingestionItems">, "textCut" | "extractNote">): boolean {
  return item.textCut ?? (item.extractNote ?? "").includes(IMPORT_TEXT_CUT_NOTE);
}

/**
 * Whether the Import file holds its whole text (2026-11-17): read into
 * storage, and not cut at the import's limit. A file read long ago has only
 * its preview; its company file is read again on the server.
 */
export function importHasWholeText(item: Pick<Doc<"ingestionItems">, "textStorageId" | "extractNote" | "textCut">): boolean {
  return item.textStorageId !== undefined && !importTextCut(item);
}

/** The company file category an Import category is filed under on approval. */
export function companyFileCategoryFor(
  category: Doc<"ingestionItems">["category"]
): NonNullable<Doc<"companyFiles">["category"]> | null {
  switch (category) {
    case "final_pd":
    case "draft":
    case "review_copy":
    case "transcript":
    case "supporting":
      return category;
    // A file of the company, not of a fiscal year: company background, which
    // a draft reads as a file added by hand (2026-11-17 company files entry).
    case "company_file":
      return "background";
    default:
      return null;
  }
}

type ApproveRefusalCode = Infer<typeof approveRefusalValidator>;
type ImportCompany =
  | { kind: "client"; client: Doc<"clients"> }
  | { kind: "create"; name: string; industry?: string; fromProjects: boolean }
  | { kind: "refuse"; reason: ApproveRefusalCode; detail?: string };

/**
 * The company an Import file is approved into, by the app's company key
 * (as porting matches projects), failing closed (D7: never merge or pick
 * on its own): the one active company with the key; a key merged into
 * another company is refused with that company's name, so a person moves
 * the file there; two active companies with the key are refused. A key only
 * projects carry gets its company row made from them, as the company page
 * does; a new key gets a new company with the industry picked on the sheet.
 */
async function importCompanyPlan(ctx: QueryCtx, item: Doc<"ingestionItems">): Promise<ImportCompany> {
  const key = item.companyKey;
  if (!key) return { kind: "refuse", reason: "needs_check" };
  const active = await ctx.db
    .query("clients")
    .withIndex("by_status_and_nameKey", (q) => q.eq("status", "active").eq("nameKey", key))
    .take(2);
  if (active.length > 1) return { kind: "refuse", reason: "company_unclear" };
  if (active.length === 1) return { kind: "client", client: active[0] };
  const merged = await mergedClientForKey(ctx, key);
  if (merged) {
    const kept = await activeClientAfterMerges(ctx, merged);
    return { kind: "refuse", reason: "company_merged", ...(kept ? { detail: `Merged into ${kept.name}` } : {}) };
  }
  const picks = await newCompanyPicks(ctx, key);
  const projects = await dashboardCompanyForKey(ctx, key);
  if (projects && projects.projectCount > 0) {
    const industry = picks?.industry ?? (await projectIndustry(ctx, key)) ?? undefined;
    return {
      kind: "create",
      name: projects.clientName.trim() || item.clientName?.trim() || key,
      ...(industry ? { industry } : {}),
      fromProjects: true,
    };
  }
  const band = await importCompanyRow(ctx, "review", key);
  const name = (band?.displayName.trim() || item.clientName?.trim() || key).slice(0, 200);
  return { kind: "create", name, ...(picks?.industry ? { industry: picks.industry } : {}), fromProjects: false };
}

/** Shared read-only check for why a review file cannot be approved right now. */
async function evaluateApproveReadiness(
  ctx: QueryCtx,
  item: Doc<"ingestionItems">
): Promise<
  | { ok: false; reason: ApproveRefusalCode; detail?: string }
  | {
      ok: true;
      companyKey: string;
      category: NonNullable<ReturnType<typeof companyFileCategoryFor>>;
      found: Exclude<ImportCompany, { kind: "refuse" }>;
    }
> {
  const refusal = approveRefusalFor(item);
  if (refusal) return { ok: false, reason: refusal };
  const category = companyFileCategoryFor(item.category);
  if (!category || !item.companyKey) {
    return { ok: false, reason: "needs_check" };
  }
  const found = await importCompanyPlan(ctx, item);
  if (found.kind === "refuse") {
    return { ok: false, reason: found.reason, ...(found.detail ? { detail: found.detail } : {}) };
  }
  const industry = found.kind === "client" ? found.client.industry : found.industry;
  if (item.category === "final_pd" && !industry?.trim()) {
    return { ok: false, reason: "no_industry", detail: "Pick an industry for this company." };
  }
  return { ok: true, companyKey: item.companyKey, category, found };
}

async function approveBlockForItem(
  ctx: QueryCtx,
  item: Doc<"ingestionItems">
): Promise<{ reason: ApproveRefusalCode; detail?: string } | undefined> {
  const check = await evaluateApproveReadiness(ctx, item);
  if (check.ok) return undefined;
  return { reason: check.reason, ...(check.detail ? { detail: check.detail } : {}) };
}

/** Makes the company an approval found no row for: the sheet's picked industry, its projects linked. */
async function createImportCompany(
  ctx: MutationCtx,
  key: string,
  plan: Extract<ImportCompany, { kind: "create" }>,
  actor: Doc<"users">
): Promise<Doc<"clients">> {
  const now = Date.now();
  const clientId = await ctx.db.insert("clients", {
    name: plan.name,
    nameKey: key,
    ...(plan.industry ? { industry: plan.industry } : {}),
    status: "active",
    nameHistoryComplete: true,
    createdBy: actor._id,
    createdAt: now,
    updatedAt: now,
  });
  // Projects with the key reach their new company's files, as when the
  // company page makes a company from its projects.
  if (plan.fromProjects) await linkKeyProjectsPage(ctx, key, clientId, null);
  // The company is made: what the sheet held for it until now has done its job.
  const picks = await newCompanyPicks(ctx, key);
  if (picks) await ctx.db.delete(picks._id);
  return (await ctx.db.get(clientId))!;
}

type ApproveOutcome =
  | { state: "approved" | "already"; companyFileId?: Id<"companyFiles">; readOnServer?: boolean }
  | { state: "refused"; reason: ApproveRefusalCode; detail?: string };

/**
 * Approves one Import file in the caller's mutation (2026-11-17): the
 * refusals first, then the company (found or made), the company file
 * (sharing the original; `text` is the Import file's whole text, read by the
 * caller's action, when it has it), then the file approved with its link,
 * and pairing for its group. A final PD waits for its Brain check. Safe to
 * run again: an approved file is "already", and its company file is found.
 */
async function approveOneFile(
  ctx: MutationCtx,
  itemId: Id<"ingestionItems">,
  read: { text: string; textStorageId: Id<"_storage"> } | undefined,
  actor: Doc<"users">,
  options: { companyKey?: string } = {}
): Promise<ApproveOutcome> {
  const item = await ctx.db.get(itemId);
  if (!item) return { state: "refused", reason: "missing" };
  if (item.status === "approved") {
    return { state: "already", ...(item.companyFileId ? { companyFileId: item.companyFileId } : {}) };
  }
  const refusal = approveRefusalFor(item);
  if (refusal) return { state: "refused", reason: refusal };
  // A company's "Approve N ready" approves only files still in that company.
  if (options.companyKey !== undefined && item.companyKey !== options.companyKey) {
    return { state: "refused", reason: "left_company" };
  }
  const readiness = await evaluateApproveReadiness(ctx, item);
  if (!readiness.ok) {
    return { state: "refused", reason: readiness.reason, ...(readiness.detail ? { detail: readiness.detail } : {}) };
  }
  // The text the action read is used only if it is still the file's whole
  // text (the file may have been read again meanwhile); otherwise the
  // original is read on the server, as for a file a person adds.
  const text =
    read && read.textStorageId === item.textStorageId && importHasWholeText(item) ? read.text : undefined;
  const { found, companyKey, category } = readiness;
  const client = found.kind === "client" ? found.client : await createImportCompany(ctx, companyKey, found, actor);
  const wholeText = text !== undefined && hasServerReadText(text) ? text : undefined;
  // A file with no original and only its preview keeps the preview: nothing else can be read.
  const previewText = item.storageId === undefined ? await readIngestionItemText(ctx, item) : undefined;
  const companyText = wholeText ?? (previewText?.trim() ? previewText : null);
  // The file's own reviewer as the Reviewer column shows it (from its
  // reviewer initials, a pick for them, or a person; an edit after approval
  // is kept through Send back), counted in its writer's reviewCount, so the
  // company file never names a writer that could be removed. A reviewer
  // that no longer exists is left out.
  const savedReviewer = await liveWriter(ctx, item.reviewerId);
  const reviewerId = savedReviewer?._id ?? null;
  const importLabels = definedFields({
    pdTitle: item.pdTitle,
    versionCode: item.versionCode,
    versionNumber: item.versionNumber,
    scienceCode: item.scienceCode,
    fiscalYearEnd: item.fiscalYearEnd,
    writerInitials: item.writerInitials,
    reviewerInitials: item.reviewerInitials,
    craReviewed: item.category === "final_pd" && item.craReviewed === true ? true : undefined,
  });
  const added = await addImportedCompanyFile(ctx, {
    clientId: client._id,
    importItemId: item._id,
    fileName: item.name,
    category,
    ...(item.storageId ? { storageId: item.storageId } : {}),
    text: companyText,
    ...(item.fiscalYear !== undefined ? { fiscalYear: item.fiscalYear } : {}),
    ...(item.pdNumber ? { pdNumber: item.pdNumber } : {}),
    ...(item.writerId ? { writerId: item.writerId } : {}),
    ...(reviewerId ? { reviewerId } : {}),
    ...(Object.keys(importLabels).length > 0 ? { importLabels } : {}),
    addedBy: actor,
  });
  const now = Date.now();
  const { after } = await patchItem(ctx, item, {
    status: "approved",
    companyFileId: added.companyFileId,
    reviewedBy: actor._id,
    reviewedAt: now,
    updatedAt: now,
    // A row read before textCut existed stores the answer now.
    ...(item.textCut === undefined && item.textStorageId !== undefined ? { textCut: importTextCut(item) } : {}),
    ...(item.category === "final_pd" && !item.brainSourceId ? { brainCheck: "waiting" as const } : {}),
  });
  await recomputeGroups(ctx, [after.pairGroupKey, item.pairGroupKey], ONE_ROW);
  return { state: "approved", companyFileId: added.companyFileId, readOnServer: added.readOnServer };
}

/** The approval's starter, while still a signed-in Admin; null otherwise. */
async function approvalActor(ctx: MutationCtx, run: Doc<"importApprovals">): Promise<Doc<"users"> | null> {
  const user = await ctx.db.get(run.startedBy);
  return user && user.role === "admin" && user.isAnonymous !== true ? user : null;
}

async function startApprovalChain(ctx: MutationCtx, approvalId: Id<"importApprovals">) {
  await ctx.scheduler.runAfter(0, internal.ingestion.runApproval, { approvalId });
}

/**
 * "Approve N ready" on a company band (2026-11-17): approves the band's
 * ready files on To review (read, nothing to check) in a scheduled chain,
 * one mutation per file, with a counter the page shows. A company whose
 * approval is still moving gets that one back, not a second.
 */
export const approveCompanyReady = mutation({
  args: { companyKey: v.string() },
  returns: v.object({
    approvalId: v.id("importApprovals"),
    ready: v.number(),
    // Set when this company's approval was already running, started by another Admin.
    alreadyRunningBy: v.optional(v.string()),
  }),
  handler: async (ctx, args) => {
    const adminId = await assertAdmin(ctx);
    if (args.companyKey === NO_COMPANY_KEY) {
      domainError("INVALID_INPUT", "Files with no company cannot be approved. Pick their company first.");
    }
    const band = await importCompanyRow(ctx, "review", args.companyKey);
    if (!band || band.ready <= 0) domainError("INVALID_STATE", "This company has no files ready to approve.");
    const now = Date.now();
    const running = await ctx.db
      .query("importApprovals")
      .withIndex("by_scope_and_companyKey_and_status", (q) =>
        q.eq("scope", "company").eq("companyKey", args.companyKey).eq("status", "running")
      )
      .take(5);
    for (const run of running) {
      if (now - run.updatedAt < APPROVAL_STALE_MS) {
        const by = run.startedBy === adminId ? null : await ctx.db.get(run.startedBy);
        return { approvalId: run._id, ready: band.ready, ...(by ? { alreadyRunningBy: userDisplayLabel(by) } : {}) };
      }
      await ctx.db.patch(run._id, { status: "stopped", updatedAt: now });
    }
    const approvalId = await ctx.db.insert("importApprovals", {
      startedBy: adminId,
      startedAt: now,
      updatedAt: now,
      scope: "company",
      companyKey: args.companyKey,
      companyName: band.displayName,
      listed: 0,
      status: "running",
      total: band.ready,
      done: 0,
      approved: 0,
      refused: 0,
    });
    await startApprovalChain(ctx, approvalId);
    return { approvalId, ready: band.ready };
  },
});

/**
 * Approve on selected files (2026-11-17): up to 100 files a call. The first
 * call starts an approval; a later call with its `approvalId` adds more of
 * the same selection to it (the page sends a large selection in parts), so
 * one counter covers them all. A file already in it is not added twice.
 */
export const approveFiles = mutation({
  args: { ids: v.array(v.id("ingestionItems")), approvalId: v.optional(v.id("importApprovals")) },
  returns: v.object({ approvalId: v.id("importApprovals"), added: v.number() }),
  handler: async (ctx, args) => {
    const adminId = await assertAdmin(ctx);
    const ids = batchIds(args.ids, `Approve up to ${SHEET_BATCH_MAX_FILES} files at a time.`);
    const now = Date.now();
    let run = args.approvalId ? await ctx.db.get(args.approvalId) : null;
    if (args.approvalId && (!run || run.startedBy !== adminId || run.scope !== "files")) {
      domainError("INVALID_INPUT", "That approval is not yours to add files to.");
    }
    if (!run) {
      const approvalId = await ctx.db.insert("importApprovals", {
        startedBy: adminId,
        startedAt: now,
        updatedAt: now,
        scope: "files",
        listed: 0,
        status: "running",
        total: 0,
        done: 0,
        approved: 0,
        refused: 0,
      });
      run = (await ctx.db.get(approvalId))!;
      await startApprovalChain(ctx, approvalId);
    } else if (run.status !== "running" || now - run.updatedAt >= APPROVAL_STALE_MS) {
      // Finished or stopped: it runs again for the files added now.
      await startApprovalChain(ctx, run._id);
    }
    let listed = run.listed ?? run.total;
    let added = 0;
    // One company's name; "" once the files are of several companies.
    let companyName: string | null | undefined = run.companyName === "" ? null : run.companyName;
    for (const id of ids) {
      const there = await ctx.db
        .query("importApprovalFiles")
        .withIndex("by_approvalId_and_itemId", (q) => q.eq("approvalId", run!._id).eq("itemId", id))
        .first();
      if (there) continue;
      const item = await ctx.db.get(id);
      await ctx.db.insert("importApprovalFiles", {
        approvalId: run._id,
        itemId: id,
        position: listed,
        state: "waiting",
        name: item?.name ?? "A file no longer in Import",
      });
      // One company's name, or none when the files are of several.
      const name = item?.clientName?.trim() || null;
      companyName = companyName === undefined ? name : companyName === name ? companyName : null;
      listed += 1;
      added += 1;
    }
    await ctx.db.patch(run._id, {
      listed,
      total: run.total + added,
      status: "running",
      updatedAt: now,
      companyName: companyName === null ? "" : companyName,
      dismissedAt: undefined,
    });
    return { approvalId: run._id, added };
  },
});

const approvalNextValidator = v.union(
  v.object({ kind: v.literal("stop") }),
  v.object({ kind: v.literal("listed") }),
  v.object({
    kind: v.literal("file"),
    fileRowId: v.id("importApprovalFiles"),
    itemId: v.id("ingestionItems"),
    textStorageId: v.optional(v.id("_storage")),
  })
);

/**
 * The approval's next step (internal): stops when the approval is not
 * running or its starter is no longer an Admin; for a company, lists a page
 * of its ready files first; then hands back the next waiting file (with
 * where its whole text is, when Import has it), or finishes the approval.
 */
export const approvalNext = internalMutation({
  args: { approvalId: v.id("importApprovals") },
  returns: approvalNextValidator,
  handler: async (ctx, args): Promise<Infer<typeof approvalNextValidator>> => {
    const run = await ctx.db.get(args.approvalId);
    if (!run || run.status !== "running") return { kind: "stop" };
    const now = Date.now();
    if (!(await approvalActor(ctx, run))) {
      await ctx.db.patch(run._id, { status: "stopped", updatedAt: now });
      return { kind: "stop" };
    }
    if (run.scope === "company" && run.paged !== true && run.companyKey) {
      const companyKey = run.companyKey;
      const page = await ctx.db
        .query("ingestionItems")
        .withIndex("by_sheetTab_and_companyKey", (q) => q.eq("sheetTab", "review").eq("companyKey", companyKey))
        .paginate({ cursor: run.cursor ?? null, numItems: APPROVAL_LIST_PAGE });
      let listed = run.listed ?? 0;
      for (const item of page.page) {
        if (item.status !== "pending_review" || approveRefusalFor(item) !== null) continue;
        const there = await ctx.db
          .query("importApprovalFiles")
          .withIndex("by_approvalId_and_itemId", (q) => q.eq("approvalId", run._id).eq("itemId", item._id))
          .first();
        if (there) continue;
        await ctx.db.insert("importApprovalFiles", {
          approvalId: run._id,
          itemId: item._id,
          position: listed,
          state: "waiting",
          name: item.name,
        });
        listed += 1;
      }
      await ctx.db.patch(run._id, {
        cursor: page.continueCursor,
        paged: page.isDone,
        listed,
        // The band's ready count until every page is read, then exactly the files listed.
        total: page.isDone ? listed : Math.max(run.total, listed),
        updatedAt: now,
      });
      return { kind: "listed" };
    }
    const next = await ctx.db
      .query("importApprovalFiles")
      .withIndex("by_approvalId_and_state_and_position", (q) => q.eq("approvalId", run._id).eq("state", "waiting"))
      .first();
    if (!next) {
      await ctx.db.patch(run._id, { status: "done", total: run.done, updatedAt: now });
      return { kind: "stop" };
    }
    const item = await ctx.db.get(next.itemId);
    return {
      kind: "file",
      fileRowId: next._id,
      itemId: next.itemId,
      ...(item && importHasWholeText(item) ? { textStorageId: item.textStorageId } : {}),
    };
  },
});

/** What one approved file came to, for the approval's counters and the batch result. */
async function recordApprovalFile(
  ctx: MutationCtx,
  fileRow: Doc<"importApprovalFiles">,
  outcome: ApproveOutcome
): Promise<void> {
  const run = await ctx.db.get(fileRow.approvalId);
  await ctx.db.patch(fileRow._id, {
    state: outcome.state,
    ...(outcome.state === "refused" ? { reason: outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}) } : {}),
  });
  if (!run) return;
  await ctx.db.patch(run._id, {
    done: run.done + 1,
    approved: run.approved + (outcome.state === "refused" ? 0 : 1),
    refused: run.refused + (outcome.state === "refused" ? 1 : 0),
    updatedAt: Date.now(),
  });
}

/**
 * Approves one file of an approval (internal; the chain's one mutation per
 * file). `text` is the Import file's whole text, read from storage by the
 * chain's action. A file row already settled is left as it is (a retried
 * step), so nothing is made or counted twice.
 */
export const approveImportFile = internalMutation({
  args: {
    fileRowId: v.id("importApprovalFiles"),
    // The Import file's whole text as the action read it, and from which stored file.
    text: v.optional(v.string()),
    textStorageId: v.optional(v.id("_storage")),
  },
  returns: v.object({ state: v.string(), reason: v.optional(approveRefusalValidator) }),
  handler: async (ctx, args) => {
    const fileRow = await ctx.db.get(args.fileRowId);
    if (!fileRow || fileRow.state !== "waiting") return { state: fileRow?.state ?? "missing" };
    const run = await ctx.db.get(fileRow.approvalId);
    const actor = run ? await approvalActor(ctx, run) : null;
    if (!run || !actor || run.status !== "running") return { state: "stopped" };
    const read = args.text !== undefined && args.textStorageId ? { text: args.text, textStorageId: args.textStorageId } : undefined;
    const outcome = await approveOneFile(ctx, fileRow.itemId, read, actor, run.scope === "company" ? { companyKey: run.companyKey } : {});
    await recordApprovalFile(ctx, fileRow, outcome);
    return { state: outcome.state, ...(outcome.state === "refused" ? { reason: outcome.reason } : {}) };
  },
});

/**
 * A file whose approval threw (a text too long to keep, say): left on To
 * review, and named. `text_not_read`: its text could not be read from
 * storage, so it was not tried; approving it again tries again.
 */
export const recordApprovalFailure = internalMutation({
  args: { fileRowId: v.id("importApprovalFiles"), reason: v.optional(v.literal("text_not_read")) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const fileRow = await ctx.db.get(args.fileRowId);
    if (!fileRow || fileRow.state !== "waiting") return null;
    await recordApprovalFile(
      ctx,
      fileRow,
      args.reason === "text_not_read"
        ? { state: "refused", reason: "text_not_read", detail: "Try again." }
        : { state: "refused", reason: "not_saved" }
    );
    return null;
  },
});

/**
 * One step of an approval's chain (internal): up to ten files, each read
 * here (an action, since an Import file's whole text is in storage) and
 * approved in its own mutation, then the next step is scheduled. A file
 * that fails is left on To review and named; the chain goes on.
 */
export const runApproval = internalAction({
  args: { approvalId: v.id("importApprovals") },
  returns: v.null(),
  handler: async (ctx, args) => {
    let files = 0;
    // Listing steps do not count as files, but are bounded too.
    for (let step = 0; step < APPROVAL_STEP_FILES * 3 && files < APPROVAL_STEP_FILES; step++) {
      const next: Infer<typeof approvalNextValidator> = await ctx.runMutation(internal.ingestion.approvalNext, {
        approvalId: args.approvalId,
      });
      if (next.kind === "stop") return null;
      if (next.kind === "listed") continue;
      files += 1;
      let text: string | undefined;
      // A failed read of one file's text refuses that file in plain words;
      // the chain goes on with the next.
      try {
        if (next.textStorageId) {
          const blob = await ctx.storage.get(next.textStorageId);
          text = blob ? await blob.text() : undefined;
        }
      } catch (error) {
        console.error("runApproval: a file's text could not be read", { itemId: next.itemId, error: String(error) });
        await ctx.runMutation(internal.ingestion.recordApprovalFailure, { fileRowId: next.fileRowId, reason: "text_not_read" });
        continue;
      }
      try {
        await ctx.runMutation(internal.ingestion.approveImportFile, {
          fileRowId: next.fileRowId,
          ...(text !== undefined && next.textStorageId ? { text, textStorageId: next.textStorageId } : {}),
        });
      } catch (error) {
        console.error("runApproval: a file could not be approved", { itemId: next.itemId, error: String(error) });
        await ctx.runMutation(internal.ingestion.recordApprovalFailure, { fileRowId: next.fileRowId });
      }
    }
    await ctx.scheduler.runAfter(0, internal.ingestion.runApproval, args);
    return null;
  },
});

const approvalProgressValidator = v.object({
  approvalId: v.id("importApprovals"),
  scope: v.union(v.literal("company"), v.literal("files")),
  companyName: v.optional(v.string()),
  status: v.union(v.literal("running"), v.literal("done"), v.literal("stopped")),
  // When its chain last moved (2026-11-17): the page says a running
  // approval stopped once this is APPROVAL_STALE_MS old, on its own timer,
  // since this query does not run again as time passes.
  lastProgressAt: v.number(),
  total: v.number(),
  done: v.number(),
  approved: v.number(),
  refused: v.number(),
  startedAt: v.number(),
  // Started by the signed-in Admin (only they close its line), else by whom.
  mine: v.boolean(),
  startedByName: v.optional(v.string()),
});

/** Approvals running at once that the line shows (every Admin's). */
const APPROVALS_SHOWN = 5;

/**
 * The approvals the line under the toolbar shows, newest first: every
 * approval still running, whoever started it (so two Admins see the same
 * company's approval), and the signed-in Admin's latest one until they
 * close its line. Empty for anyone but an Admin.
 */
export const approvalProgress = query({
  args: {},
  returns: v.array(approvalProgressValidator),
  handler: async (ctx) => {
    const adminId = await adminOrNull(ctx);
    if (adminId === null) return [];
    // A stopped approval (no progress for APPROVAL_STALE_MS) its starter
    // closed stays closed (2026-11-19, from code review); one still moving
    // always shows, whoever closed it.
    const now = Date.now();
    const running = (
      await ctx.db
        .query("importApprovals")
        .withIndex("by_status_and_startedAt", (q) => q.eq("status", "running"))
        .order("desc")
        .take(APPROVALS_SHOWN * 2)
    )
      .filter((run) => !(run.dismissedAt !== undefined && now - run.updatedAt >= APPROVAL_STALE_MS))
      .slice(0, APPROVALS_SHOWN);
    const latest = await ctx.db
      .query("importApprovals")
      .withIndex("by_startedBy_and_startedAt", (q) => q.eq("startedBy", adminId as Id<"users">))
      .order("desc")
      .first();
    const runs = [...running];
    if (latest && latest.dismissedAt === undefined && !runs.some((run) => run._id === latest._id)) runs.push(latest);
    runs.sort((a, b) => b.startedAt - a.startedAt);
    const names = new Map<Id<"users">, string>();
    const out = [];
    for (const run of runs) {
      const mine = run.startedBy === adminId;
      if (!mine && !names.has(run.startedBy)) {
        const user = await ctx.db.get(run.startedBy);
        names.set(run.startedBy, user ? userDisplayLabel(user) : "another Admin");
      }
      out.push(
        definedFields({
          approvalId: run._id,
          scope: run.scope,
          companyName: run.companyName || undefined,
          status: run.status,
          lastProgressAt: run.updatedAt,
          total: Math.max(run.total, run.done),
          done: run.done,
          approved: run.approved,
          refused: run.refused,
          startedAt: run.startedAt,
          mine,
          startedByName: mine ? undefined : names.get(run.startedBy),
        })
      );
    }
    return out;
  },
});

/** The files an approval left on To review, with why (up to 100), for "Show why". */
export const approvalRefusals = query({
  args: { approvalId: v.id("importApprovals") },
  returns: v.object({
    files: v.array(
      v.object({
        itemId: v.id("ingestionItems"),
        name: v.string(),
        reason: approveRefusalValidator,
        detail: v.optional(v.string()),
      })
    ),
    more: v.boolean(),
  }),
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return { files: [], more: false };
    const rows = await ctx.db
      .query("importApprovalFiles")
      .withIndex("by_approvalId_and_state_and_position", (q) => q.eq("approvalId", args.approvalId).eq("state", "refused"))
      .take(APPROVAL_REFUSALS_LISTED + 1);
    return {
      files: rows.slice(0, APPROVAL_REFUSALS_LISTED).map((row) =>
        definedFields({ itemId: row.itemId, name: row.name, reason: row.reason ?? "not_saved", detail: row.detail })
      ),
      more: rows.length > APPROVAL_REFUSALS_LISTED,
    };
  },
});

/** Closes an approval's line on the page; a running approval goes on. */
export const dismissApproval = mutation({
  args: { approvalId: v.id("importApprovals") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const adminId = await assertAdmin(ctx);
    const run = await ctx.db.get(args.approvalId);
    if (!run || run.startedBy !== adminId) return null;
    await ctx.db.patch(run._id, { dismissedAt: Date.now() });
    return null;
  },
});

// ─── Brain check (2026-11-17) ───────────────────────────────────────────────
// A person reads each approved final PD's scrubbed Brain copy before one is
// made (the 2026-11-17 Brain copy amendment's condition): the copy, its
// warnings, what the check does not cover, and an "Also remove" box. Then
// "Add to the Brain" (importSource with the import file's links, approved,
// its embedding queued, the file's brainSourceId set) or "Keep out of the
// Brain", which is remembered. The company file is not touched either way.

/** Words a person may add to Also remove, and how long each may be. */
const ALSO_REMOVE_MAX_WORDS = 30;
const ALSO_REMOVE_MAX_CHARS = 80;
const BRAIN_CHECK_PAGE_MAX = 25;

/** The Also remove words, trimmed, each once, bounded. */
function cleanAlsoRemove(words: readonly string[]): string[] {
  const cleaned = [...new Set(words.map((word) => word.replace(/\s+/g, " ").trim()).filter(Boolean))];
  if (cleaned.length > ALSO_REMOVE_MAX_WORDS) {
    domainError("INVALID_INPUT", `Add up to ${ALSO_REMOVE_MAX_WORDS} words to Also remove.`);
  }
  if (cleaned.some((word) => word.length > ALSO_REMOVE_MAX_CHARS)) {
    domainError("INVALID_INPUT", `Each Also remove entry can be at most ${ALSO_REMOVE_MAX_CHARS} characters.`);
  }
  return cleaned;
}

export const BRAIN_CHECK_GONE = "This PD is no longer waiting for a Brain check.";
export const BRAIN_COPY_CHANGED = "The Brain copy changed since you read it. Read it again, then add it.";
export const BRAIN_COPY_DIFFERS =
  "This PD is already in the Brain as a different copy. Send back to review the approved file that copy came from, then check this one again, or keep this one out.";

/** Greptile on PR #45 (2026-11-19): the same text is in the Brain with other labels than the ones the person read. */
export const BRAIN_COPY_LABELS_DIFFER =
  "This PD is already in the Brain with another title, industry or writer. Remove that copy on the Brain page first, or keep this one out.";

/**
 * Whether an approved Brain source holds the labels a person read for this
 * copy (`brainCopySeen`'s title, industry, writer and tier; the title holds
 * the fiscal year). Reusing it as this copy would keep its own labels
 * (`importSource` changes them only on a pending match).
 */
function brainSourceHasLabels(
  source: Pick<Doc<"brainSources">, "title" | "industry" | "writerName" | "writerTier">,
  fields: { title: string; industry: string; writerName?: string; writerTier: number }
): boolean {
  return (
    source.title === fields.title &&
    source.industry === fields.industry &&
    (source.writerName ?? "").trim() === (fields.writerName ?? "").trim() &&
    source.writerTier === fields.writerTier
  );
}

/**
 * The fingerprint of a Brain copy as the person read it: its text and what
 * the Brain stores with it (title, industry, writer and tier), so a change
 * to any of them between reading and adding is refused until read again.
 */
export function brainCopySeen(fields: { content: string; title: string; industry: string; writerName?: string; writerTier: number }): string {
  return brainContentHash(JSON.stringify([fields.content, fields.title, fields.industry, fields.writerName ?? "", fields.writerTier]));
}

const brainCheckRowValidator = v.object({
  _id: v.id("ingestionItems"),
  name: v.string(),
  companyKey: v.string(),
  companyName: v.string(),
  fiscalYear: v.optional(v.number()),
  pdNumber: v.optional(v.string()),
  pdTitle: v.optional(v.string()),
  versionCode: v.optional(pdVersionCodeValidator),
  versionNumber: v.optional(v.number()),
  writerName: v.optional(v.string()),
  scienceCode: v.optional(v.string()),
});

/** The lowest writer rank (a weight of 1); every older PD's rank is from this to 0. */
const BRAIN_CHECK_TOP_WRITER_RANK = -1000;

/**
 * The approved final PDs waiting for a Brain check. Since 2026-11-18
 * (second, owner) in two parts, each one indexed range of the same index,
 * so neither reads the other's rows (review 48, P3-3): "recent", the PDs of
 * the last three fiscal years (no writer rank, see withBrainCheckOrder),
 * newest year first, then company; then "rest", the other PDs, highest
 * writer weight first, then newest year, then company, with a PD of no
 * fiscal year last within its writer. Every page reads at most 25 rows and
 * returns every row it reads. Which part a PD is in is stored when it is
 * written, by the server's year; the New Year cron writes them again.
 * `recentFromYear` is still accepted from older pages and not needed. With
 * no `part`, company by company, then by year, as before.
 */
export const brainCheckFiles = query({
  args: {
    paginationOpts: paginationOptsValidator,
    part: v.optional(v.union(v.literal("recent"), v.literal("rest"))),
    recentFromYear: v.optional(v.number()),
  },
  returns: paginationResultValidator(brainCheckRowValidator),
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return EMPTY_PAGE;
    let result: { page: Doc<"ingestionItems">[]; isDone: boolean; continueCursor: string };
    if (args.part === "recent") {
      result = await ctx.db
        .query("ingestionItems")
        .withIndex("by_brainCheck_brainCheckWriterRank_brainCheckYearRank_companyKey", (q) =>
          q.eq("brainCheck", "waiting").eq("brainCheckWriterRank", undefined)
        )
        .paginate(boundedPage(args.paginationOpts, BRAIN_CHECK_PAGE_MAX));
    } else if (args.part === "rest") {
      result = await ctx.db
        .query("ingestionItems")
        .withIndex("by_brainCheck_brainCheckWriterRank_brainCheckYearRank_companyKey", (q) =>
          q.eq("brainCheck", "waiting").gte("brainCheckWriterRank", BRAIN_CHECK_TOP_WRITER_RANK)
        )
        .paginate(boundedPage(args.paginationOpts, BRAIN_CHECK_PAGE_MAX));
    } else {
      result = await ctx.db
        .query("ingestionItems")
        .withIndex("by_brainCheck_and_companyKey_and_fiscalYear", (q) => q.eq("brainCheck", "waiting"))
        .paginate(boundedPage(args.paginationOpts, BRAIN_CHECK_PAGE_MAX));
    }
    const labelled = await withWriterLabels(ctx, result.page.map(sheetRow));
    return {
      ...result,
      page: result.page.map((item, index) =>
        definedFields({
          _id: item._id,
          name: item.name,
          companyKey: item.companyKey ?? NO_COMPANY_KEY,
          companyName: item.clientName?.trim() || item.companyKey || "",
          fiscalYear: item.fiscalYear,
          pdNumber: item.pdNumber,
          pdTitle: item.pdTitle,
          versionCode: item.versionCode,
          versionNumber: item.versionNumber,
          writerName: labelled[index]?.writerName,
          scienceCode: item.scienceCode,
        })
      ),
    };
  },
});

/** Waiting PDs one run of rerankBrainCheck writes again. */
const BRAIN_CHECK_RERANK_PAGE = 100;

/**
 * Writes every PD waiting for a Brain check again through patchItem, so it
 * has its place in the Brain check order (2026-11-18 (second)). Internal,
 * paged, safe to run again. The New Year cron runs it, so the PDs of the
 * year that stopped being one of the last three move to the second part;
 * run it by hand when PDs were already waiting before this change was
 * deployed (a deploy of the whole Import stack at once has none).
 */
export const rerankBrainCheck = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.object({ moved: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("ingestionItems")
      .withIndex("by_brainCheck_and_companyKey_and_fiscalYear", (q) => q.eq("brainCheck", "waiting"))
      .paginate({ cursor: args.cursor ?? null, numItems: BRAIN_CHECK_RERANK_PAGE });
    let moved = 0;
    for (const item of page.page) {
      if ((await patchItem(ctx, item, {})).changed) moved += 1;
    }
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.ingestion.rerankBrainCheck, { cursor: page.continueCursor });
    return { moved, done: page.isDone };
  },
});

const brainCheckTargetValidator = v.object({ textStorageId: v.optional(v.id("_storage")), preview: v.optional(v.string()) });
type BrainCheckTarget = Infer<typeof brainCheckTargetValidator>;

/** A final PD waiting for its Brain check, for the check's actions (with the caller's identity). */
export const brainCheckTarget = internalQuery({
  args: { itemId: v.id("ingestionItems") },
  returns: brainCheckTargetValidator,
  handler: async (ctx, args) => {
    await assertAdmin(ctx);
    const item = await ctx.db.get(args.itemId);
    if (!item || item.status !== "approved" || item.brainCheck !== "waiting") {
      domainError("INVALID_STATE", BRAIN_CHECK_GONE);
    }
    return definedFields({
      textStorageId: item.textStorageId,
      preview: await readIngestionItemText(ctx, item),
    });
  },
});

/** The Import file's text for its Brain copy: its whole text in storage, else its preview. */
async function brainCheckText(
  ctx: ActionCtx,
  target: { textStorageId?: Id<"_storage">; preview?: string }
): Promise<string> {
  if (target.textStorageId) {
    const blob = await ctx.storage.get(target.textStorageId);
    if (blob) return await blob.text();
  }
  return target.preview ?? "";
}

const brainPreviewValidator = v.union(
  v.object({
    ok: v.literal(true),
    content: v.string(),
    title: v.string(),
    industry: v.string(),
    writerName: v.optional(v.string()),
    warnings: v.array(v.string()),
    notCovered: v.string(),
    // The copy's fingerprint: "Add to the Brain" adds only the copy the person read.
    seen: v.string(),
  }),
  v.object({ ok: v.literal(false), code: v.string(), reason: v.string(), notCovered: v.string() })
);

/**
 * The scrubbed Brain copy a final PD would get, or the plain reason it
 * cannot have one, with the words a person added to Also remove. Nothing
 * is written.
 */
export const previewBrainCopy = action({
  args: { itemId: v.id("ingestionItems"), alsoRemove: v.array(v.string()) },
  returns: brainPreviewValidator,
  handler: async (ctx, args): Promise<Infer<typeof brainPreviewValidator>> => {
    const alsoRemove = cleanAlsoRemove(args.alsoRemove);
    const target: BrainCheckTarget = await ctx.runQuery(internal.ingestion.brainCheckTarget, { itemId: args.itemId });
    const text = await brainCheckText(ctx, target);
    const copy: Infer<typeof importBrainCopyResultValidator> = await ctx.runQuery(internal.ingestion.importBrainCopyPreview, {
      itemId: args.itemId,
      text,
      alsoRemove,
    });
    if (!copy.ok) return { ok: false, code: copy.code, reason: copy.reason, notCovered: copy.notCovered };
    return definedFields({
      ok: true as const,
      content: copy.fields.content,
      title: copy.fields.title,
      industry: copy.fields.industry,
      writerName: copy.fields.writerName,
      warnings: copy.warnings,
      notCovered: copy.notCovered,
      seen: brainCopySeen(copy.fields),
    });
  },
});

const brainAddResultValidator = v.union(
  v.object({ ok: v.literal(true), outcome: v.union(v.literal("added"), v.literal("matched")), sourceId: v.id("brainSources") }),
  // `changed` (2026-11-17): the copy is no longer the one the person read,
  // so the page offers Check again to read it as it is now.
  v.object({ ok: v.literal(false), reason: v.string(), changed: v.optional(v.literal(true)) })
);

/**
 * Adds a final PD's scrubbed copy to the Brain (internal; the action reads
 * its text). The copy is made again here, in the same transaction as the
 * write, and must be the one the person read (`seen`). A leak refusal is
 * logged with its log reason only, never the word. Dedup is importSource's:
 * a pending match is approved and reused, an approved one reused, a revoked
 * one refused in plain words (the PD stays in Brain check).
 */
export const finishBrainCheck = internalMutation({
  args: { itemId: v.id("ingestionItems"), text: v.string(), alsoRemove: v.array(v.string()), seen: v.string() },
  returns: brainAddResultValidator,
  handler: async (ctx, args): Promise<Infer<typeof brainAddResultValidator>> => {
    const adminId = await assertAdmin(ctx);
    const item = await ctx.db.get(args.itemId);
    if (!item || item.status !== "approved" || item.brainCheck !== "waiting") return { ok: false, reason: BRAIN_CHECK_GONE };
    const copy = await importBrainCopyFor(ctx, item, args.text, cleanAlsoRemove(args.alsoRemove));
    if (!copy.ok) {
      if (copy.code === "names_left") {
        await ctx.db.insert("brainAuditLog", { action: "reject", actorId: adminId, reason: copy.logReason, at: Date.now() });
      }
      return { ok: false, reason: copy.reason };
    }
    if (brainCopySeen(copy.fields) !== args.seen) return { ok: false, reason: BRAIN_COPY_CHANGED, changed: true };
    const { importItemId, importContentHash, ...fields } = copy.fields;
    // A Brain source this file already matches (by its bytes, then by text)
    // is reused only when it holds exactly this scrubbed copy: one approved
    // on the old page unscrubbed, or a copy made with other Also remove
    // words, is never linked as this one.
    // A source revoked by Send back to review (2026-11-17) is passed over:
    // it undid an approval, so this copy, read by a person just now, is new.
    // A true final PD (T/S, not promotedFromDraft) also supersedes a revoked
    // draft/review source and re-homes an active source that pointed at one.
    const isTrueFinal =
      item.category === "final_pd" &&
      item.promotedFromDraft !== true &&
      item.versionCode !== "W" &&
      item.versionCode !== "R";
    const match = await findImportMatch(ctx, brainContentHash(fields.content), importContentHash, {
      skipSentBack: true,
      skipRevokedDraft: isTrueFinal,
      content: fields.content,
    });
    if (match && match.status !== "revoked" && match.content !== fields.content) {
      return { ok: false, reason: BRAIN_COPY_DIFFERS };
    }
    // An approved match keeps its own labels, so it is reused only when they
    // are the ones the person read; a pending match or a draft source being
    // re-homed by a true final PD takes this copy's writer/tier labels.
    const rehomingDraftMatch =
      Boolean(match && match.status === "approved" && isTrueFinal) &&
      match?.importItemId !== importItemId &&
      (await isDraftImportItem(ctx, match?.importItemId));
    const labelsMatch =
      !match || match.status !== "approved"
        ? true
        : rehomingDraftMatch
          ? match.title === fields.title && match.industry === fields.industry
          : brainSourceHasLabels(match, fields);
    if (!labelsMatch) {
      return { ok: false, reason: BRAIN_COPY_LABELS_DIFFER };
    }
    const result = await importSource(
      ctx,
      {
        ...fields,
        approve: true,
        importItem: { itemId: importItemId, contentHash: importContentHash },
        supersedeSentBack: true,
        supersedeRevokedDraft: isTrueFinal,
        rehomeDraftSource: isTrueFinal,
      },
      adminId
    );
    if (result.outcome === "revoked") return { ok: false, reason: result.message };
    await patchItem(ctx, item, {
      brainSourceId: result.sourceId,
      brainCheck: "added",
      brainCheckedBy: adminId,
      brainCheckedAt: Date.now(),
      updatedAt: Date.now(),
    });
    return { ok: true, outcome: result.outcome, sourceId: result.sourceId };
  },
});

/** "Add to the Brain" in the Brain check: the copy the person read (`seen`), with their Also remove words. */
export const addToBrain = action({
  args: { itemId: v.id("ingestionItems"), alsoRemove: v.array(v.string()), seen: v.string() },
  returns: brainAddResultValidator,
  handler: async (ctx, args): Promise<Infer<typeof brainAddResultValidator>> => {
    const target: BrainCheckTarget = await ctx.runQuery(internal.ingestion.brainCheckTarget, { itemId: args.itemId });
    const text = await brainCheckText(ctx, target);
    return await ctx.runMutation(internal.ingestion.finishBrainCheck, {
      itemId: args.itemId,
      text,
      alsoRemove: args.alsoRemove,
      seen: args.seen,
    });
  },
});

/** "Keep out of the Brain": remembered on the file; its company file stays. */
export const keepOutOfBrain = mutation({
  args: { itemId: v.id("ingestionItems") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const adminId = await assertAdmin(ctx);
    const item = await ctx.db.get(args.itemId);
    if (!item || item.status !== "approved" || item.brainCheck !== "waiting") domainError("INVALID_STATE", BRAIN_CHECK_GONE);
    await patchItem(ctx, item, {
      brainCheck: "kept_out",
      brainCheckedBy: adminId,
      brainCheckedAt: Date.now(),
      updatedAt: Date.now(),
    });
    return null;
  },
});

// ─── Kept out undo (2026-11-18 (second), docs/product-domain.md) ───────────

/** Files one "Put back in Brain check" call takes. */
export const REOPEN_BRAIN_CHECK_MAX_FILES = 100;

// missing: no longer in Import; not_approved: not on Approved (sent back,
// say); not_final_pd: only a final PD has a Brain check; not_kept_out: it
// is waiting, or was added to the Brain (Send back undoes an add).
const reopenRefusalValidator = v.union(
  v.literal("missing"),
  v.literal("not_approved"),
  v.literal("not_final_pd"),
  v.literal("not_kept_out")
);

/**
 * "Put back in Brain check" (Admins only, owner 2026-11-18): undoes "Keep
 * out of the Brain". Each approved final PD that was kept out waits for its
 * Brain check again (`brainCheck` "waiting", who and when cleared), through
 * patchItem, so the Brain check count and the company bands follow, and
 * takes its place in the Brain check order. Nothing is added to the Brain:
 * a person still reads the copy first. One `reopen_brain_check` row in
 * importFileEvents per file. Any other file is refused by name and left as
 * it is.
 */
export const reopenBrainCheck = mutation({
  args: { ids: v.array(v.id("ingestionItems")) },
  returns: v.object({
    reopened: v.array(v.id("ingestionItems")),
    refused: v.array(v.object({ id: v.id("ingestionItems"), reason: reopenRefusalValidator })),
  }),
  handler: async (ctx, args) => {
    const adminId = await assertAdmin(ctx);
    if (args.ids.length === 0) domainError("INVALID_INPUT", "Select at least one file.");
    if (args.ids.length > REOPEN_BRAIN_CHECK_MAX_FILES) {
      domainError("INVALID_INPUT", `Put back up to ${REOPEN_BRAIN_CHECK_MAX_FILES} files at a time.`);
    }
    const reopened: Id<"ingestionItems">[] = [];
    const refused: Array<{ id: Id<"ingestionItems">; reason: Infer<typeof reopenRefusalValidator> }> = [];
    for (const id of new Set(args.ids)) {
      const item = await ctx.db.get(id);
      if (!item) refused.push({ id, reason: "missing" });
      else if (item.status !== "approved") refused.push({ id, reason: "not_approved" });
      else if (item.category !== "final_pd") refused.push({ id, reason: "not_final_pd" });
      else if (item.brainCheck !== "kept_out") refused.push({ id, reason: "not_kept_out" });
      else {
        const now = Date.now();
        await patchItem(ctx, item, {
          brainCheck: "waiting",
          brainCheckedBy: undefined,
          brainCheckedAt: undefined,
          updatedAt: now,
        });
        await ctx.db.insert("importFileEvents", { itemId: id, action: "reopen_brain_check", userId: adminId, at: now });
        reopened.push(id);
      }
    }
    return { reopened, refused };
  },
});

// ─── Send back to review, and edit after approval (2026-11-17) ──────────────
// Owner decisions of 2026-11-17 (docs/product-domain.md, the fifth entry of
// that day). Send back to review, Admin only, undoes an approval (a file
// approved to the wrong company, say): the company file the approval made is
// removed by the company file delete path (its original is the Import
// file's own and stays; drafts keep the text versions they read), the
// file's Brain copy is revoked as an audited unlearn unless another approved
// Import file still links it (then only this file lets go of it), and the
// file goes back to To review with its labels. A company the approval made
// stays. Edit after approval, Admin only, changes an approved file's
// metadata (writer, reviewer, science code, PD title, "Reviewed by CRA"),
// never the file itself, and never its company, category or fiscal year:
// the company file and the Brain copy follow. Every Send back and every
// edit is a row in importFileEvents.

/** Files one Send back call takes (each removes a company file and may revoke a Brain copy). */
export const SEND_BACK_MAX_FILES = 50;

/** The Brain audit log's reason for a revoke made by Send back. */
export const SEND_BACK_BRAIN_REASON = "Sent back to review on Import";

/**
 * What one Send back call may read, in bytes as stored (2026-11-18): Convex
 * allows a transaction 16 MiB, and a file's own row, its Brain copy (whole
 * text) and its company file may each be large. The call counts what each
 * file read, and once this much is spent it stops before the next file and
 * returns the rest as not reached; the page sends those in its next call.
 * The first file of a call always goes, so every call moves on.
 */
export const SEND_BACK_READ_BUDGET = 6 * 1024 * 1024;

/** What one file's other reads may come to (counts, audit rows, the storage check, the revoke's lessons). */
const SEND_BACK_FILE_OVERHEAD = 128 * 1024;

/** A stored document's size, near enough for the read budget. */
function storedSize(doc: unknown): number {
  return doc ? JSON.stringify(doc).length : 0;
}

// missing: no longer in Import; not_approved: not on Approved (already sent
// back, say); approval_running: an approval that holds it is still moving
// (its company's, or one of picked files where it is still waiting), and
// would take the file straight back once it is ready on To review.
const sendBackRefusalValidator = v.union(v.literal("missing"), v.literal("not_approved"), v.literal("approval_running"));

/**
 * Rows of approvals a file is still waiting in that one Send back reads for
 * it, newest first (2026-11-19, Greptile on PR #46). A file waits in few
 * approvals; when this many are read and none is moving, the file is
 * refused as approval_running, since the read could not show that none is.
 */
const FILE_WAITING_ROWS_READ = 20;

/** Whether an approval of this company is still moving (not stalled), so a file sent back now would be approved again. */
async function companyApprovalMoving(ctx: MutationCtx, companyKey: string | undefined): Promise<boolean> {
  if (!companyKey) return false;
  const running = await ctx.db
    .query("importApprovals")
    .withIndex("by_scope_and_companyKey_and_status", (q) => q.eq("scope", "company").eq("companyKey", companyKey).eq("status", "running"))
    .take(5);
  return running.some((run) => Date.now() - run.updatedAt < APPROVAL_STALE_MS);
}

/**
 * Whether an approval of picked files that is still moving (not stalled)
 * has this file waiting, so it would approve it again once it is back on To
 * review. Read by the file (`by_itemId_and_state`), so no number of other
 * running or stalled approvals hides one.
 */
async function waitingInFileApproval(ctx: MutationCtx, itemId: Id<"ingestionItems">): Promise<boolean> {
  const rows = await ctx.db
    .query("importApprovalFiles")
    .withIndex("by_itemId_and_state", (q) => q.eq("itemId", itemId).eq("state", "waiting"))
    .order("desc")
    .take(FILE_WAITING_ROWS_READ);
  for (const row of rows) {
    const run = await ctx.db.get(row.approvalId);
    if (run && run.scope === "files" && run.status === "running" && Date.now() - run.updatedAt < APPROVAL_STALE_MS) return true;
  }
  return rows.length >= FILE_WAITING_ROWS_READ;
}

const sendBackResultValidator = v.object({
  sentBack: v.array(v.id("ingestionItems")),
  refused: v.array(v.object({ id: v.id("ingestionItems"), reason: sendBackRefusalValidator })),
  // Sent back with no company file to remove (removed by hand since, or
  // approved on the old page, which made none).
  companyFileGone: v.array(v.id("ingestionItems")),
  // Sent back with its Brain copy left in the Brain, because another
  // approved Import file still links it.
  brainKept: v.array(v.id("ingestionItems")),
  // Sent back with its Brain copy revoked.
  brainRevoked: v.array(v.id("ingestionItems")),
  // 2026-11-18: not looked at in this call, because its read budget was
  // spent (SEND_BACK_READ_BUDGET); the page sends them again, unchanged.
  notReached: v.array(v.id("ingestionItems")),
});
type SendBackResult = Infer<typeof sendBackResultValidator>;

/**
 * Another approved Import file (not `itemId`) that still points at this
 * Brain source, or null when none does. Every approved file with a Brain
 * copy names it in its own brainSourceId (finishBrainCheck sets it, through
 * the Brain's link rows), so the index on brainSourceId and status answers
 * exactly that, completely, and reads at most two files: never the copies
 * that are not approved, nor any file's text preview past those two.
 */
async function otherApprovedLink(
  ctx: MutationCtx,
  sourceId: Id<"brainSources">,
  itemId: Id<"ingestionItems">
): Promise<Doc<"ingestionItems"> | null> {
  const approved = await ctx.db
    .query("ingestionItems")
    .withIndex("by_brainSourceId_and_status", (q) => q.eq("brainSourceId", sourceId).eq("status", "approved"))
    .take(2);
  return approved.find((row) => row._id !== itemId) ?? null;
}

/**
 * Sends one approved Import file back to To review in the caller's mutation
 * (the steps above). The company file is the one the approval recorded, or
 * one made from this file (by_importItemId) when the link is missing.
 */
/**
 * Stops every stalled approval that could still approve this file once it is
 * back on To review (2026-11-19, from code review): an approval of picked
 * files it still waits in, and an approval of its company. Send back runs
 * only past stalled ones (companyApprovalMoving, waitingInFileApproval), but
 * a stalled one stays running, so its queued step, or a new batch added to
 * it, would approve the sent-back file again. A stopped approval never runs
 * another step (approveImportFile and runApproval check for running).
 */
async function stopStalledApprovalsHolding(ctx: MutationCtx, item: Doc<"ingestionItems">): Promise<void> {
  const now = Date.now();
  const stop = async (run: Doc<"importApprovals"> | null) => {
    if (run && run.status === "running" && now - run.updatedAt >= APPROVAL_STALE_MS) {
      await ctx.db.patch(run._id, { status: "stopped", updatedAt: now });
    }
  };
  const rows = await ctx.db
    .query("importApprovalFiles")
    .withIndex("by_itemId_and_state", (q) => q.eq("itemId", item._id).eq("state", "waiting"))
    .take(FILE_WAITING_ROWS_READ);
  for (const row of rows) {
    const run = await ctx.db.get(row.approvalId);
    if (run?.scope === "files") await stop(run);
  }
  if (item.companyKey) {
    const companyKey = item.companyKey;
    const running = await ctx.db
      .query("importApprovals")
      .withIndex("by_scope_and_companyKey_and_status", (q) => q.eq("scope", "company").eq("companyKey", companyKey).eq("status", "running"))
      .take(5);
    for (const run of running) await stop(run);
  }
}

async function sendBackOne(
  ctx: MutationCtx,
  item: Doc<"ingestionItems">,
  adminId: Id<"users">,
  options: {
    // The Brain audit log's reason for a revoke (2026-11-18 (second): the
    // old page job names itself).
    brainReason?: string;
    // What becomes of the file's Brain copy (2026-11-18 (second), the old
    // page job): "auto" revokes it unless another approved file still
    // links it (Send back's rule); "revoke" revokes it; "unlink" never
    // revokes it, only this file lets go.
    brainPolicy?: "auto" | "revoke" | "unlink";
  } = {}
): Promise<{
  companyFile: "removed" | "gone";
  brain: "revoked" | "shared" | "already_removed" | "none";
  groups: string[];
  /** What it read, near enough, for the call's read budget. */
  readBytes: number;
}> {
  await stopStalledApprovalsHolding(ctx, item);
  const brainPolicy = options.brainPolicy ?? "auto";
  const source = item.brainSourceId ? await ctx.db.get(item.brainSourceId) : null;
  const other =
    source && source.status !== "revoked" && brainPolicy !== "revoke" ? await otherApprovedLink(ctx, source._id, item._id) : null;

  const companyFileId =
    item.companyFileId ??
    (await ctx.db
      .query("companyFiles")
      .withIndex("by_importItemId", (q) => q.eq("importItemId", item._id))
      .first())?._id;
  const companyFileDoc = companyFileId ? await ctx.db.get(companyFileId) : null;
  const companyFile =
    companyFileId && (await removeImportedCompanyFile(ctx, companyFileId, item._id, adminId)) ? "removed" : "gone";

  let brain: "revoked" | "shared" | "already_removed" | "none" = "none";
  if (source?.status === "revoked") {
    // Removed from the Brain already (on the Brain page, or by another
    // file's Send back): nothing more to unlearn, and nothing stays.
    brain = "already_removed";
  } else if (source) {
    if (brainPolicy === "unlink" || (brainPolicy === "auto" && other)) {
      // Only this file lets go: the copy stays (for the other file, which
      // retrieval now reads its company from, or for the route that made it).
      brain = "shared";
      if (other && source.importItemId === item._id) await patchBrainSource(ctx, source, { importItemId: other._id });
    } else {
      await revokeBrainSourceRow(ctx, source, adminId, options.brainReason ?? SEND_BACK_BRAIN_REASON, { sentBackItemId: item._id });
      brain = "revoked";
    }
  }

  const now = Date.now();
  const { after } = await patchItem(ctx, item, {
    status: "pending_review",
    companyFileId: undefined,
    brainSourceId: undefined,
    brainCheck: undefined,
    brainCheckedBy: undefined,
    brainCheckedAt: undefined,
    reviewedBy: undefined,
    reviewedAt: undefined,
    sentBackBy: adminId,
    sentBackAt: now,
    updatedAt: now,
  });
  await ctx.db.insert("importFileEvents", {
    itemId: item._id,
    action: "send_back",
    userId: adminId,
    at: now,
    ...(companyFileId ? { companyFileId } : {}),
    companyFile,
    ...(source ? { brainSourceId: source._id } : {}),
    brain: brain === "shared" ? "unlinked" : brain,
  });
  return {
    companyFile,
    brain,
    groups: [after.pairGroupKey, item.pairGroupKey],
    readBytes: storedSize(source) + storedSize(other) + storedSize(companyFileDoc) + SEND_BACK_FILE_OVERHEAD,
  };
}

/**
 * Send back to review (Admins only): up to 50 approved Import files, each
 * back on To review with its labels, its company file removed and its Brain
 * copy revoked (or only unlinked when another approved file still links
 * it). A file no longer in Import or not approved is refused by name and
 * left as it is; the rest go. Counts, pairing and writers' file counts move
 * through patchItem; pairing for the groups is scheduled. Once the call has
 * read SEND_BACK_READ_BUDGET, the files it has not looked at yet come back
 * in notReached, untouched, for the page's next call.
 */
export const sendBackToReview = mutation({
  args: { ids: v.array(v.id("ingestionItems")) },
  returns: sendBackResultValidator,
  handler: async (ctx, args): Promise<SendBackResult> => {
    const adminId = await assertAdmin(ctx);
    if (args.ids.length === 0) domainError("INVALID_INPUT", "Select at least one file.");
    if (args.ids.length > SEND_BACK_MAX_FILES) {
      domainError("INVALID_INPUT", `Send back up to ${SEND_BACK_MAX_FILES} files at a time.`);
    }
    const result: SendBackResult = {
      sentBack: [],
      refused: [],
      companyFileGone: [],
      brainKept: [],
      brainRevoked: [],
      notReached: [],
    };
    const groups = new Set<string>();
    const ids = [...new Set(args.ids)];
    let spent = 0;
    for (const [index, id] of ids.entries()) {
      if (index > 0 && spent >= SEND_BACK_READ_BUDGET) {
        result.notReached = ids.slice(index);
        break;
      }
      const item = await ctx.db.get(id);
      spent += storedSize(item);
      if (!item) {
        result.refused.push({ id, reason: "missing" });
        continue;
      }
      if (item.status !== "approved") {
        result.refused.push({ id, reason: "not_approved" });
        continue;
      }
      if ((await companyApprovalMoving(ctx, item.companyKey)) || (await waitingInFileApproval(ctx, id))) {
        result.refused.push({ id, reason: "approval_running" });
        continue;
      }
      const done = await sendBackOne(ctx, item, adminId);
      spent += done.readBytes;
      result.sentBack.push(id);
      if (done.companyFile === "gone") result.companyFileGone.push(id);
      if (done.brain === "shared") result.brainKept.push(id);
      if (done.brain === "revoked") result.brainRevoked.push(id);
      for (const key of done.groups) groups.add(key);
    }
    await recomputeGroups(ctx, groups, MANY_ROWS);
    return result;
  },
});

// ─── Files approved on the old page (2026-11-18 (second), owner) ────────────
// Before Approve on Import (2026-11-17, fourth), the old /admin/ingestion
// page approved files straight into the Brain and put none on a company
// page. The owner decided (2026-11-18, answer 5) that every such file is
// sent back to review and approved again through the Brain check before
// bulk Brain checks start; transcripts and supporting files lose their
// Brain copy for good, since only final PDs get one now (answer 4).
//
// An old-page approval is exactly an approved Import file with no
// companyFileId and no brainCheck: the old finalizeApproval wrote neither,
// the new path always writes companyFileId (and brainCheck on a final PD),
// and nothing but Send back clears companyFileId (deleting a company file
// by hand leaves the Import row alone).
//
// Which copy is revoked (root decision after review 48, P2-2): only a copy
// the old page's own approval of this file made. The old approval
// (finalizeApproval on origin/main) called importSource in the same
// mutation that wrote reviewedBy and reviewedAt: a new copy is a "pd_pair"
// made by that Admin at that moment, with no importItemId (the field did
// not exist); a matched copy (dedup by text) was returned as it was, made
// earlier by another route (a report nomination, writer feedback, a curated
// import) or by another file's approval, and kept its own status. Every
// other copy is only unlinked from the file, never revoked; one whose origin
// cannot be told is unlinked and counted as unknown origin.

/** Approved Import files one step of the old page job reads (each row holds a text preview of up to 8,000 characters). */
const OLD_APPROVALS_PAGE = 50;

/**
 * How far apart a copy's createdAt and the file's reviewedAt may be for the
 * copy to count as made by that approval. The old approval wrote both in one
 * mutation, so they are the same time or a few milliseconds apart; a copy
 * made by another route a second earlier is still told apart.
 */
export const OLD_PAGE_SAME_APPROVAL_MS = 1000;

/** Approved files read to see whether a copy made by an old-page approval is shared with an Import file approved on the new path. */
const OLD_COPY_LINKS_READ = 20;

/** The Brain audit log's reason for a copy the old page job revokes. */
export const OLD_APPROVAL_BRAIN_REASON = "Approved on the old Import page without a scrub; sent back to review";

/** Why a copy is what the job takes it to be, for the owner's report. */
export type OldCopyDetail =
  // Made by this file's own old-page approval: revoked.
  | "made_by_this_approval"
  // Made by this file's approval, but an Import file approved on the new path shares it: only unlinked.
  | "shared_with_import_file"
  // Names another Import file as its own: only unlinked.
  | "names_another_file"
  // Not a PD copy (writer feedback, a CRA letter): another route, only unlinked.
  | "not_an_import_copy"
  // Made before this file's approval (another route, or another file's approval): only unlinked.
  | "made_before_this_approval"
  // The file has no approval time, or the copy's creator or time does not match it: unknown origin, only unlinked.
  | "no_approval_time"
  | "creator_or_time_differs"
  // Nothing to change in the Brain.
  | "no_copy"
  | "already_removed"
  // Held by an approval still moving: not sent back.
  | "approval_running";

/**
 * Where an old-page file's Brain copy came from (pure; see above): "own"
 * when this file's old-page approval made it, "other_route" when the data
 * shows it came from elsewhere, "unknown" when it cannot be told.
 */
export function oldPageCopyOrigin(
  item: Pick<Doc<"ingestionItems">, "_id" | "reviewedAt" | "reviewedBy">,
  source: Pick<Doc<"brainSources">, "kind" | "createdAt" | "createdBy" | "importItemId">
): { origin: "own" | "other_route" | "unknown"; detail: OldCopyDetail } {
  if (source.importItemId !== undefined && source.importItemId !== item._id) {
    return { origin: "other_route", detail: "names_another_file" };
  }
  if (source.kind !== "pd_pair") return { origin: "other_route", detail: "not_an_import_copy" };
  if (item.reviewedAt === undefined) return { origin: "unknown", detail: "no_approval_time" };
  if (source.createdAt < item.reviewedAt - OLD_PAGE_SAME_APPROVAL_MS) {
    return { origin: "other_route", detail: "made_before_this_approval" };
  }
  if (
    source.createdAt <= item.reviewedAt + OLD_PAGE_SAME_APPROVAL_MS &&
    item.reviewedBy !== undefined &&
    source.createdBy === item.reviewedBy
  ) {
    return { origin: "own", detail: "made_by_this_approval" };
  }
  return { origin: "unknown", detail: "creator_or_time_differs" };
}

const oldApprovalOutcomeValidator = v.union(
  v.literal("revoke"),
  v.literal("unlink_only"),
  v.literal("unknown_origin"),
  v.literal("held"),
  v.literal("skipped")
);
type OldApprovalOutcome = Infer<typeof oldApprovalOutcomeValidator>;

const oldApprovalTotalsValidator = v.object({
  // Old-page approvals found, each counted once (held ones included).
  found: v.number(),
  // Sent back to To review (0 in a dry run).
  sentBack: v.number(),
  // By outcome (a dry run counts what a real run would do):
  // its copy revoked with a confirmed erasure (made by this file's approval);
  revoke: v.number(),
  // its copy only unlinked (another route made it, or an Import file approved on the new path shares it);
  unlinkOnly: v.number(),
  // its copy only unlinked because where it came from cannot be told;
  unknownOrigin: v.number(),
  // held by an approval still moving, so not sent back (run again later);
  held: v.number(),
  // sent back with no copy to change (none, or already removed from the Brain).
  skipped: v.number(),
});
type OldApprovalTotals = Infer<typeof oldApprovalTotalsValidator>;

const NO_OLD_APPROVALS: OldApprovalTotals = {
  found: 0,
  sentBack: 0,
  revoke: 0,
  unlinkOnly: 0,
  unknownOrigin: 0,
  held: 0,
  skipped: 0,
};

function addOldApprovalTotals(a: OldApprovalTotals, b: OldApprovalTotals): OldApprovalTotals {
  const out = { ...a };
  for (const key of Object.keys(out) as Array<keyof OldApprovalTotals>) out[key] = a[key] + b[key];
  return out;
}

const OUTCOME_TOTAL: Record<OldApprovalOutcome, keyof OldApprovalTotals> = {
  revoke: "revoke",
  unlink_only: "unlinkOnly",
  unknown_origin: "unknownOrigin",
  held: "held",
  skipped: "skipped",
};

// One file's line in a step's report (at most OLD_APPROVALS_PAGE a step).
const oldApprovalCopyValidator = v.object({
  itemId: v.id("ingestionItems"),
  outcome: oldApprovalOutcomeValidator,
  detail: v.string(),
  sourceId: v.optional(v.id("brainSources")),
  kind: v.optional(v.string()),
  docType: v.optional(v.string()),
  // When the copy was made, and when the old page approved the file.
  createdAt: v.optional(v.number()),
  approvedAt: v.optional(v.number()),
});
type OldApprovalCopy = Infer<typeof oldApprovalCopyValidator>;

/** Whether this approved Import file was approved on the old page (see above). */
export function approvedOnOldPage(item: Pick<Doc<"ingestionItems">, "status" | "companyFileId" | "brainCheck">): boolean {
  return item.status === "approved" && item.companyFileId === undefined && item.brainCheck === undefined;
}

/**
 * Whether an Import file approved on the new path (or more files than are
 * read) links this copy besides `itemId`: then a copy this file's approval
 * made is only unlinked. Other old-page files that share it do not keep it:
 * they are sent back by this job too, and find it already removed.
 */
async function sharedWithImportFile(
  ctx: MutationCtx,
  sourceId: Id<"brainSources">,
  itemId: Id<"ingestionItems">
): Promise<{ shared: boolean; readBytes: number }> {
  const rows = await ctx.db
    .query("ingestionItems")
    .withIndex("by_brainSourceId_and_status", (q) => q.eq("brainSourceId", sourceId).eq("status", "approved"))
    .take(OLD_COPY_LINKS_READ + 1);
  const others = rows.filter((row) => row._id !== itemId);
  return {
    shared: others.length >= OLD_COPY_LINKS_READ || others.some((row) => !approvedOnOldPage(row)),
    readBytes: rows.reduce((sum, row) => sum + storedSize(row), 0),
  };
}

/**
 * What the job does with one old-page file (a real run and a dry run alike):
 * reads its copy and decides by oldPageCopyOrigin and sharedWithImportFile.
 */
async function planOldApproval(
  ctx: MutationCtx,
  item: Doc<"ingestionItems">
): Promise<{ line: OldApprovalCopy; policy: "revoke" | "unlink"; readBytes: number }> {
  const base = { itemId: item._id, ...(item.reviewedAt !== undefined ? { approvedAt: item.reviewedAt } : {}) };
  const source = item.brainSourceId ? await ctx.db.get(item.brainSourceId) : null;
  let readBytes = storedSize(source);
  if (!source) {
    return { line: { ...base, outcome: "skipped", detail: "no_copy" }, policy: "unlink", readBytes };
  }
  const about = { ...base, sourceId: source._id, kind: source.kind, docType: source.docType, createdAt: source.createdAt };
  if (source.status === "revoked") {
    return { line: { ...about, outcome: "skipped", detail: "already_removed" }, policy: "unlink", readBytes };
  }
  const { origin, detail } = oldPageCopyOrigin(item, source);
  if (origin === "unknown") return { line: { ...about, outcome: "unknown_origin", detail }, policy: "unlink", readBytes };
  if (origin === "other_route") return { line: { ...about, outcome: "unlink_only", detail }, policy: "unlink", readBytes };
  const links = await sharedWithImportFile(ctx, source._id, item._id);
  readBytes += links.readBytes;
  if (links.shared) {
    return { line: { ...about, outcome: "unlink_only", detail: "shared_with_import_file" }, policy: "unlink", readBytes };
  }
  return { line: { ...about, outcome: "revoke", detail }, policy: "revoke", readBytes };
}

/**
 * Sends back to review every file approved on the old /admin/ingestion page
 * (internal, owner-run once after the label and writer backfills; the
 * 2026-11-18 (second) deploy order). Each goes back to To review with its
 * labels and a send_back event, through Send back's own sendBackOne. Its
 * Brain copy is revoked as an audited unlearn with a confirmed erasure
 * (reason OLD_APPROVAL_BRAIN_REASON) only when this file's own old-page
 * approval made it and no Import file approved on the new path shares it;
 * every other copy is only unlinked from the file (see above). A later
 * Brain check of a final PD makes a new, scrubbed copy.
 *
 * `actorUserId` names the Admin in the events and the Brain audit log; it is
 * never an authorization input (the function is internal), and the job
 * checks at every step that it is still an Admin, stopping and writing
 * nothing more once it is not. `dryRun: true` writes nothing and reports
 * what a real run would do. Each step reports, per file, its outcome, why,
 * and its copy's kind, doc type, creation time and the file's approval time
 * (at most 50 lines a step, logged), and the counts by outcome; the last step
 * logs the totals. Pages `by_status` "approved", 50 rows a step; a step stops
 * at SEND_BACK_READ_BUDGET and runs again from the same page, passing over
 * the files it already counted there (`passedOnPage`), so no file is counted
 * twice. A file held by an approval still moving is not sent back; run the
 * job again later. Safe to run again.
 */
export const sendBackOldApprovals = internalMutation({
  args: {
    actorUserId: v.id("users"),
    dryRun: v.boolean(),
    cursor: v.optional(v.union(v.string(), v.null())),
    totals: v.optional(oldApprovalTotalsValidator),
    // Files of this page already counted by an earlier step that stopped at the read budget.
    passedOnPage: v.optional(v.array(v.id("ingestionItems"))),
  },
  returns: v.object({
    step: oldApprovalTotalsValidator,
    totals: oldApprovalTotalsValidator,
    copies: v.array(oldApprovalCopyValidator),
    stopped: v.optional(v.literal("actor_not_admin")),
    done: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const before = args.totals ?? NO_OLD_APPROVALS;
    const actor = await ctx.db.get(args.actorUserId);
    if (!isLoginMember(actor) || actor.role !== "admin") {
      console.warn("[sendBackOldApprovals] stopped: the actor is not an Admin, so nothing more was sent back", { totals: before });
      return { step: NO_OLD_APPROVALS, totals: before, copies: [], stopped: "actor_not_admin" as const, done: true };
    }
    const cursor = args.cursor ?? null;
    const page = await ctx.db
      .query("ingestionItems")
      .withIndex("by_status", (q) => q.eq("status", "approved"))
      .paginate({ cursor, numItems: OLD_APPROVALS_PAGE });
    const passed = new Set(args.passedOnPage ?? []);
    const step = { ...NO_OLD_APPROVALS };
    const copies: OldApprovalCopy[] = [];
    const groups = new Set<string>();
    let spent = 0;
    let handled = 0;
    let finishedPage = true;
    for (const item of page.page) {
      if (passed.has(item._id)) continue;
      spent += storedSize(item);
      if (!approvedOnOldPage(item)) continue;
      if (handled > 0 && spent >= SEND_BACK_READ_BUDGET) {
        finishedPage = false;
        break;
      }
      handled += 1;
      step.found += 1;
      if ((await companyApprovalMoving(ctx, item.companyKey)) || (await waitingInFileApproval(ctx, item._id))) {
        step.held += 1;
        copies.push({ itemId: item._id, outcome: "held", detail: "approval_running" });
        // It stays on this page: never counted again if the page is read again.
        passed.add(item._id);
        continue;
      }
      const plan = await planOldApproval(ctx, item);
      spent += plan.readBytes;
      step[OUTCOME_TOTAL[plan.line.outcome]] += 1;
      copies.push(plan.line);
      if (args.dryRun) {
        passed.add(item._id);
        continue;
      }
      const done = await sendBackOne(ctx, item, actor._id, { brainReason: OLD_APPROVAL_BRAIN_REASON, brainPolicy: plan.policy });
      spent += done.readBytes;
      step.sentBack += 1;
      // Final review P2-1: a copy left approved waits for an Admin's
      // decision on /admin/brain; an unknown-origin one holds the build.
      if ((plan.line.outcome === "unknown_origin" || plan.line.outcome === "unlink_only") && plan.line.sourceId) {
        await recordOldPageCopy(ctx, {
          sourceId: plan.line.sourceId,
          itemId: item._id,
          outcome: plan.line.outcome,
          detail: plan.line.detail,
        });
      }
      for (const key of done.groups) groups.add(key);
    }
    if (!args.dryRun) await recomputeGroups(ctx, groups, MANY_ROWS);
    const totals = addOldApprovalTotals(before, step);
    const done = finishedPage && page.isDone;
    console.log(`[sendBackOldApprovals] ${args.dryRun ? "dry run " : ""}step`, { step, copies });
    if (done) {
      console.log(`[sendBackOldApprovals] ${args.dryRun ? "dry run " : ""}done`, { totals });
    } else {
      await ctx.scheduler.runAfter(0, internal.ingestion.sendBackOldApprovals, {
        actorUserId: actor._id,
        dryRun: args.dryRun,
        cursor: finishedPage ? page.continueCursor : cursor,
        totals,
        // Sent back files leave the page; the ones counted that stay are passed over next time.
        passedOnPage: finishedPage ? [] : [...passed],
      });
    }
    return { step, totals, copies, done };
  },
});

const approvedEditFieldValidator = v.union(
  v.literal("writer"),
  v.literal("reviewer"),
  v.literal("scienceCode"),
  v.literal("pdTitle"),
  v.literal("craReviewed")
);
type ApprovedEditField = Infer<typeof approvedEditFieldValidator>;

/** The longest PD title an Admin may give a file. */
export const MAX_PD_TITLE = 200;

/** Why an edit after approval cannot go on this file, in plain words. */
const APPROVED_EDIT_REFUSALS: Record<ApprovedEditField, string> = {
  writer: "A writer only goes on a final PD, draft or review copy.",
  reviewer: "A reviewer only goes on a final PD, draft or review copy.",
  pdTitle: "A PD title only goes on a final PD, draft or review copy.",
  scienceCode: "A science code only goes on a final PD.",
  craReviewed: "Only a final PD can be marked as reviewed by CRA.",
};

export const NOT_APPROVED_ANY_MORE = "This file is no longer approved. Change it on To review.";

const approvedEditPatchValidator = v.object({
  writer: v.optional(writerChoiceValidator),
  // null: no reviewer.
  reviewer: v.optional(v.union(writerChoiceValidator, v.null())),
  scienceCode: v.optional(v.string()),
  // "" clears the title (the sheet then shows the file name).
  pdTitle: v.optional(v.string()),
  craReviewed: v.optional(v.boolean()),
});

type AuditChange = NonNullable<Doc<"importFileEvents">["changes"]>[number];

/** A PD title as it is stored: trimmed, inner spaces collapsed; undefined for none. */
function cleanPdTitle(value: string): string | undefined {
  const title = value.trim().replace(/\s+/g, " ");
  if (title.length > MAX_PD_TITLE) domainError("INVALID_INPUT", `A PD title can be up to ${MAX_PD_TITLE} characters.`);
  return title || undefined;
}

/** A writer's label as it is now, for the audit row; undefined for none or a writer gone since. */
async function writerAuditLabel(ctx: MutationCtx, id: Id<"pdWriters"> | undefined): Promise<string | undefined> {
  const writer = await liveWriter(ctx, id);
  return writer ? await writerLabel(ctx, writer) : undefined;
}

/** Greptile on PR #46 (2026-11-19): the writer check could not read every live project whose people the Brain copy hides. */
export const WRITER_CHECK_INCOMPLETE =
  "Could not check this writer against everyone the company's projects name, so the writer was not changed.";

/** A name as compared with a person's: case, accents and spacing set aside. */
function personKey(name: string): string {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/**
 * What a writer's name on an approved final PD's Brain copy would give
 * away about its company (2026-11-17, edit after approval), or null: a form
 * of the company's names, by the Brain check's own test (findIdentityLeak
 * over the company's name, its other names, the file's client name and its
 * website's stem), or the whole name of a person its projects interviewed.
 * The Brain check scrubs both out of the text, so a writer label must not
 * bring them back.
 */
async function writerNameGivesAwayCompany(
  ctx: MutationCtx,
  item: Doc<"ingestionItems">,
  name: string
): Promise<{ kind: "company"; form: string } | { kind: "person" } | null> {
  const company = item.companyKey ? await importClientForKey(ctx, item.companyKey) : null;
  const organizations = [item.clientName, company?.name, ...(company ? await companyOtherNames(ctx, company) : [])].filter(
    (value): value is string => Boolean(value?.trim())
  );
  const host = websiteHost(company?.website);
  const stem = host ? domainStem(host) : null;
  const form = findIdentityLeak(name, organizations, stem ? [stem] : []);
  if (form !== null) return { kind: "company", form };
  if (!company) return null;
  const wanted = personKey(name);
  // The same live projects companyIdentityNames reads (projects awaiting
  // deletion skipped before the 50 are counted), or a refusal when they
  // could not all be read.
  const live = await liveCompanyProjects(ctx, company._id);
  if (!live.complete) domainError("INVALID_STATE", WRITER_CHECK_INCOMPLETE);
  for (const project of live.projects) {
    if ((project.interviewees ?? []).some((person) => personKey(person) === wanted)) return { kind: "person" };
  }
  return null;
}

/** Most approved files sharing one Brain copy the writer check reads; more and the edit is refused. */
const SHARED_COPY_FILES_READ = 20;

/**
 * writerNameGivesAwayCompany for every company whose approved file shares
 * this file's Brain copy (2026-11-19, from code review): two companies' PDs
 * can share one copy when their scrubbed text matches, and the copy's writer
 * label is read by every company's search. Refused when more files share it
 * than one call reads.
 */
async function writerNameGivesAwayAnyCompany(
  ctx: MutationCtx,
  item: Doc<"ingestionItems">,
  name: string
): Promise<{ kind: "company"; form: string } | { kind: "person" } | null> {
  const own = await writerNameGivesAwayCompany(ctx, item, name);
  if (own !== null || !item.brainSourceId) return own;
  const sharing = await ctx.db
    .query("ingestionItems")
    .withIndex("by_brainSourceId_and_status", (q) => q.eq("brainSourceId", item.brainSourceId).eq("status", "approved"))
    .take(SHARED_COPY_FILES_READ + 1);
  if (sharing.length > SHARED_COPY_FILES_READ) domainError("INVALID_STATE", WRITER_CHECK_INCOMPLETE);
  const checked = new Set([item.companyKey ?? ""]);
  for (const other of sharing) {
    const key = other.companyKey ?? "";
    if (checked.has(key)) continue;
    checked.add(key);
    const given = await writerNameGivesAwayCompany(ctx, other, name);
    if (given !== null) return given;
  }
  return null;
}

/**
 * Edit after approval (Admins only): an approved file's writer, reviewer,
 * science code, PD title or "Reviewed by CRA" mark. Metadata only: the
 * file, its text, company, category and fiscal year never change here (Send
 * back to review moves a file). A writer chosen here is set on this file
 * alone, never a firm-wide pick for its initials (approved files keep
 * skipping picks, the freeze rule). The company file's own fields follow
 * (writerId, reviewerId and the labels it stores), and so does the Brain
 * copy when the file has one (writer's name and tier, science code, on the
 * source and its card, which retrieval reads them from: no new embed, but
 * for a tier change on a copy still embedded with its old tier). A final
 * PD's new writer must not name its company or a person its projects
 * interviewed (writerNameGivesAwayCompany). One importFileEvents row lists
 * every field that changed, before and after. Returns the fields that
 * changed and whether the Brain copy changed too.
 */
export const editApprovedFile = mutation({
  args: { id: v.id("ingestionItems"), patch: approvedEditPatchValidator },
  // brainUpdated: its Brain copy's labels changed too (retrieval reads them from the copy's card).
  returns: v.object({ changed: v.array(approvedEditFieldValidator), brainUpdated: v.boolean() }),
  handler: async (ctx, args) => {
    const adminId = await assertAdmin(ctx);
    const item = await ctx.db.get(args.id);
    if (!item) domainError("NOT_FOUND", ITEM_NOT_FOUND);
    if (item.status !== "approved") domainError("INVALID_STATE", NOT_APPROVED_ANY_MORE);
    const asked = (Object.keys(args.patch) as ApprovedEditField[]).filter((key) => args.patch[key] !== undefined);
    if (asked.length === 0) domainError("INVALID_INPUT", "Choose a detail to change.");
    const category = item.category ?? "unknown";
    for (const field of asked) {
      if (!approvedEditApplies(field, { status: item.status, category })) domainError("INVALID_INPUT", APPROVED_EDIT_REFUSALS[field]);
    }

    const patch: Partial<IngestionItemFields> = {};
    const labelsAdded: Array<"writerName" | "scienceCode" | "pdTitle"> = [];
    const changes: AuditChange[] = [];
    let newWriter: Doc<"pdWriters"> | null = null;

    // The writer and the science code are checked and cleaned as on To review.
    const sheet =
      args.patch.writer !== undefined || args.patch.scienceCode !== undefined
        ? labelPatchFields({
            ...(args.patch.writer !== undefined ? { writer: args.patch.writer } : {}),
            ...(args.patch.scienceCode !== undefined ? { scienceCode: args.patch.scienceCode } : {}),
          })
        : null;
    if (sheet?.writer) {
      const chosen = await writerForChoice(ctx, sheet.writer, { by: adminId });
      if (chosen._id !== item.writerId) {
        const label = await writerLabel(ctx, chosen);
        // A final PD's writer is its Brain copy's label (the writer's own
        // name, else its label, as the copy is made): never a name the
        // Brain check scrubbed out. The whole edit is refused, so nothing
        // (not even a writer made for a typed name) is kept.
        if (category === "final_pd") {
          const given = await writerNameGivesAwayAnyCompany(ctx, item, chosen.name?.trim() || label);
          if (given?.kind === "company") {
            domainError(
              "INVALID_INPUT",
              `That writer's name holds the company's name ("${given.form}"), so it cannot go on this PD's Brain copy. Choose the writer by their own name.`
            );
          }
          if (given?.kind === "person") {
            domainError(
              "INVALID_INPUT",
              "That writer's name is a person the company's projects interviewed, so it cannot go on this PD's Brain copy. Choose the writer by their own name."
            );
          }
        }
        Object.assign(patch, { writerId: chosen._id, writerName: label, writerNameSource: "person" as const, writerBeforePick: undefined });
        labelsAdded.push("writerName");
        changes.push(
          definedFields({
            field: "writer" as const,
            before: item.writerId,
            after: chosen._id,
            beforeLabel: (await writerAuditLabel(ctx, item.writerId)) ?? item.writerName,
            afterLabel: label,
          })
        );
        newWriter = chosen;
      }
    }
    if (args.patch.reviewer !== undefined) {
      const chosen = args.patch.reviewer === null ? null : await writerForChoice(ctx, args.patch.reviewer, { by: adminId });
      if ((chosen?._id ?? undefined) !== item.reviewerId) {
        // As setFileReviewers: the file alone, and it forgets any reviewer it
        // remembered from before a pick, so every count moves in patchItem.
        Object.assign(
          patch,
          chosen
            ? {
                reviewerId: chosen._id,
                reviewerSource: "person" as const,
                reviewerBeforePick: undefined,
                reviewerInProgress: undefined,
              }
            : // "No reviewer" chosen by a person: no reviewerId, reviewerSource
              // "person", so its reviewer initials never fill it again (after a
              // Send back too) and the next approval files none.
              {
                reviewerId: undefined,
                reviewerSource: "person" as const,
                reviewerBeforePick: undefined,
                reviewerInProgress: undefined,
              }
        );
        changes.push(
          definedFields({
            field: "reviewer" as const,
            before: item.reviewerId,
            after: chosen?._id,
            beforeLabel: await writerAuditLabel(ctx, item.reviewerId),
            afterLabel: chosen ? await writerLabel(ctx, chosen) : undefined,
          })
        );
      }
    }
    if (sheet?.fields.scienceCode !== undefined && sheet.fields.scienceCode !== item.scienceCode) {
      Object.assign(patch, { scienceCode: sheet.fields.scienceCode, scienceCodeSource: "person" as const });
      labelsAdded.push("scienceCode");
      changes.push(definedFields({ field: "scienceCode" as const, before: item.scienceCode, after: sheet.fields.scienceCode }));
    } else if (sheet?.fields.scienceCode !== undefined && item.scienceCodeSource !== "person") {
      // The AI's code confirmed by a person becomes theirs: the code stays,
      // and the edit is logged with where it came from before and after.
      Object.assign(patch, { scienceCodeSource: "person" as const });
      labelsAdded.push("scienceCode");
      changes.push(
        definedFields({
          field: "scienceCode" as const,
          before: item.scienceCode,
          after: item.scienceCode,
          beforeLabel: item.scienceCodeSource,
          afterLabel: "person",
        })
      );
    }
    if (args.patch.pdTitle !== undefined) {
      const title = cleanPdTitle(args.patch.pdTitle);
      if (title !== item.pdTitle) {
        patch.pdTitle = title;
        labelsAdded.push("pdTitle");
        changes.push(definedFields({ field: "pdTitle" as const, before: item.pdTitle, after: title }));
      }
    }
    if (args.patch.craReviewed !== undefined && args.patch.craReviewed !== (item.craReviewed === true)) {
      const now = Date.now();
      Object.assign(
        patch,
        args.patch.craReviewed
          ? { craReviewed: true, craReviewedBy: adminId, craReviewedAt: now }
          : { craReviewed: undefined, craReviewedBy: undefined, craReviewedAt: undefined }
      );
      changes.push({ field: "craReviewed", before: item.craReviewed ? "yes" : "no", after: args.patch.craReviewed ? "yes" : "no" });
    }
    if (Object.keys(patch).length === 0) return { changed: [], brainUpdated: false };
    if (labelsAdded.length > 0) patch.editedLabels = mergeEditedLabels(item.editedLabels, labelsAdded);
    await patchItem(ctx, item, patch, { touch: true });
    if (changes.length === 0) return { changed: [], brainUpdated: false };

    const changed = new Set(changes.map((change) => change.field));
    // The science code as the file holds it now: a confirmed AI code keeps its code.
    const scienceCodeNow = "scienceCode" in patch ? patch.scienceCode : item.scienceCode;
    // The company file's own fields follow.
    let companyFile: "updated" | "gone" = "gone";
    if (item.companyFileId) {
      const found = await updateImportedCompanyFileLabels(ctx, item.companyFileId, item._id, {
        ...(changed.has("writer") ? { writerId: patch.writerId ?? null } : {}),
        ...(changed.has("reviewer") ? { reviewerId: patch.reviewerId ?? null } : {}),
        ...(changed.has("pdTitle") ? { pdTitle: patch.pdTitle ?? null } : {}),
        ...(changed.has("scienceCode") ? { scienceCode: scienceCodeNow ?? null } : {}),
        ...(changed.has("craReviewed") ? { craReviewed: patch.craReviewed === true } : {}),
      });
      if (found) companyFile = "updated";
    }
    // The Brain copy follows its writer and science code (its title is fixed words and a year).
    let brain: "relabeled" | "reembedded" | "none" = "none";
    const source = item.brainSourceId ? await ctx.db.get(item.brainSourceId) : null;
    if (
      source &&
      source.status !== "revoked" &&
      (!source.importItemId || source.importItemId === item._id) &&
      (changed.has("writer") || changed.has("scienceCode"))
    ) {
      const resolvedBrainWriterName = newWriter ? (await writerLabel(ctx, newWriter)) || patch.writerName || null : undefined;
      const result = await relabelImportedSource(
        ctx,
        source,
        {
          ...(newWriter
            ? {
                // Match buildImportBrainCopy: prefer resolved writerLabel (linked user display name), else stored name.
                writerName: resolvedBrainWriterName ?? null,
                writerTier: writerWeight(newWriter.tier, newWriter.staffRole),
              }
            : {}),
          ...(changed.has("scienceCode") ? { scienceCode: scienceCodeNow ?? null } : {}),
        },
        adminId
      );
      if (result.changed) brain = result.reembed ? "reembedded" : "relabeled";
    }
    await ctx.db.insert("importFileEvents", {
      itemId: item._id,
      action: "edit",
      userId: adminId,
      at: Date.now(),
      changes,
      ...(item.companyFileId ? { companyFileId: item.companyFileId } : {}),
      companyFile,
      ...(source ? { brainSourceId: source._id } : {}),
      brain,
    });
    return { changed: [...changed], brainUpdated: brain !== "none" };
  },
});

const importFileEventValidator = v.object({
  _id: v.id("importFileEvents"),
  // 2026-11-18 (second): "reopen_brain_check", a kept out PD put back in Brain check.
  // 2026-12-01: "promote_draft", an Admin confirmed an orphan W/R draft as Final PD.
  action: v.union(
    v.literal("edit"),
    v.literal("send_back"),
    v.literal("reopen_brain_check"),
    v.literal("promote_draft")
  ),
  at: v.number(),
  by: v.string(),
  changes: v.array(
    v.object({
      field: approvedEditFieldValidator,
      before: v.optional(v.string()),
      after: v.optional(v.string()),
      beforeLabel: v.optional(v.string()),
      afterLabel: v.optional(v.string()),
    })
  ),
  companyFile: v.optional(v.union(v.literal("removed"), v.literal("gone"), v.literal("updated"))),
  brain: v.optional(
    v.union(
      v.literal("revoked"),
      v.literal("unlinked"),
      v.literal("already_removed"),
      v.literal("relabeled"),
      v.literal("reembedded"),
      v.literal("none")
    )
  ),
});

/** A file's Send backs and edits after approval, newest first, up to 20 (Admins only). */
export const importFileEvents = query({
  args: { id: v.id("ingestionItems") },
  returns: v.array(importFileEventValidator),
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return [];
    const rows = await ctx.db
      .query("importFileEvents")
      .withIndex("by_itemId_and_at", (q) => q.eq("itemId", args.id))
      .order("desc")
      .take(20);
    const names = new Map<Id<"users">, string>();
    const out: Infer<typeof importFileEventValidator>[] = [];
    for (const row of rows) {
      if (!names.has(row.userId)) {
        const user = await ctx.db.get(row.userId);
        names.set(row.userId, user ? userDisplayLabel(user) : "Someone no longer in Banhall");
      }
      out.push(
        definedFields({
          _id: row._id,
          action: row.action,
          at: row.at,
          by: names.get(row.userId)!,
          changes: row.changes ?? [],
          companyFile: row.companyFile,
          brain: row.brain,
        })
      );
    }
    return out;
  },
});

// ─── Writer weights (2026-11-18 (second), docs/product-domain.md) ───────────
// An Admin sets a person's writer weight on Team (users.setWriterWeight).
// Each writer row whose weight changed has its approved files' Brain copies
// re-tiered here, in scheduled steps: the copy's card and source take the
// new weight with one `relabel` audit row ("Writer weight changed on
// Team"), and nothing is embedded again (retrieval reads the weight from
// the card). A source whose vectors still carry its old weight as
// importance is embedded once, as relabelImportedSource always does.

/** Approved files of one writer read per step (each row holds a text preview of up to 8,000 characters). */
const RETIER_PAGE = 50;

/** The Brain audit log's reason for a re-tier made by a weight change on Team. */
export const RETIER_BRAIN_REASON = "Writer weight changed on Team";

/**
 * Re-tiers one writer's imported Brain copies to the writer's weight as it
 * is now (internal; users.setWriterWeight and Link schedule it). Pages the
 * writer's approved files through `by_writerId_and_sheetTab`. For a file
 * with a Brain copy it reads the copy's small card first and passes it over
 * when the card is gone or revoked, already at the weight, or the copy
 * does not name this file as its own (a copy two files share follows the
 * file it names; a copy naming no file, from the old page or another
 * route, is never re-tiered); only then does it read the source, which holds the whole text.
 * A step stops once it has read SEND_BACK_READ_BUDGET and runs again from
 * the same page, where the copies it finished are now passed over by their
 * cards, so every step moves on. A file still waiting in Brain check is
 * written again through patchItem, so it takes its new place in the Brain
 * check order (it has no Brain copy yet). Reads the weight afresh each step, so two weight changes in a row end at
 * the last one; safe to run again.
 */
export const retierWriterBrainCopies = internalMutation({
  args: {
    writerId: v.id("pdWriters"),
    cursor: v.union(v.string(), v.null()),
    // The Admin who changed the weight, named in the Brain audit log.
    actorId: v.optional(v.id("users")),
  },
  returns: v.object({ retiered: v.number(), passedOver: v.number(), waitingMoved: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const writer = await ctx.db.get(args.writerId);
    if (!writer) return { retiered: 0, passedOver: 0, waitingMoved: 0, done: true };
    const weight = writerWeight(writer.tier, writer.staffRole);
    const page = await ctx.db
      .query("ingestionItems")
      .withIndex("by_writerId_and_sheetTab", (q) => q.eq("writerId", writer._id).eq("sheetTab", "approved"))
      .paginate({ cursor: args.cursor, numItems: RETIER_PAGE });
    let retiered = 0;
    let passedOver = 0;
    let waitingMoved = 0;
    let spent = 0;
    let finishedPage = true;
    for (const item of page.page) {
      spent += storedSize(item);
      if (item.status !== "approved") continue;
      if (item.brainCheck === "waiting" && (await patchItem(ctx, item, {})).changed) waitingMoved += 1;
      if (!item.brainSourceId) continue;
      const card = await ctx.db
        .query("brainSourceCards")
        .withIndex("by_sourceId", (q) => q.eq("sourceId", item.brainSourceId!))
        .first();
      spent += storedSize(card);
      // Only a copy that names this file as its own: a Brain check made it
      // for this file. A copy naming another file follows that file; one
      // naming no file (made on the old page, or by another route and only
      // matched) is never a writer's to re-tier (owner answer 2).
      if (!card || card.status === "revoked" || card.writerTier === weight || card.importItemId !== item._id) {
        passedOver += 1;
        continue;
      }
      if (retiered > 0 && spent >= SEND_BACK_READ_BUDGET) {
        finishedPage = false;
        break;
      }
      const source = await ctx.db.get(item.brainSourceId);
      spent += storedSize(source);
      if (!source || source.status === "revoked" || source.importItemId !== item._id) {
        passedOver += 1;
        continue;
      }
      const result = await relabelImportedSource(ctx, source, { writerTier: weight }, args.actorId ?? "system", RETIER_BRAIN_REASON);
      if (result.changed) retiered += 1;
      else passedOver += 1;
    }
    const done = finishedPage && page.isDone;
    if (!done) {
      await ctx.scheduler.runAfter(0, internal.ingestion.retierWriterBrainCopies, {
        writerId: writer._id,
        cursor: finishedPage ? page.continueCursor : args.cursor,
        ...(args.actorId ? { actorId: args.actorId } : {}),
      });
    }
    return { retiered, passedOver, waitingMoved, done };
  },
});

const BACKFILL_FINAL_PD_ITEMS_PAGE = 100;

/**
 * Bounded, paginated one-off backfill (2026-12-01) that seeds `pdWriters.finalPdCount`
 * from live `category === "final_pd"` rows on `review` and `approved`. Safe to
 * re-run; never scans an unbounded set in a single transaction.
 */
export const backfillWriterFinalPdCounts = internalMutation({
  args: {
    writerCursor: v.union(v.string(), v.null()),
    currentWriterId: v.optional(v.id("pdWriters")),
    tab: v.optional(v.union(v.literal("review"), v.literal("approved"))),
    itemCursor: v.optional(v.union(v.string(), v.null())),
    runningCount: v.optional(v.number()),
    startedFrom: v.optional(
      v.object({
        id: v.id("importFinalPdCounts"),
        revision: v.number(),
      })
    ),
    restarts: v.optional(v.number()),
  },
  returns: v.object({ updated: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const restarts = args.restarts ?? 0;
    // Finish an in-progress writer whose items spanned multiple pages.
    if (args.currentWriterId) {
      const writer = await ctx.db.get(args.currentWriterId);
      const tab = args.tab ?? "review";
      let count = args.runningCount ?? 0;
      if (writer) {
        const page = await ctx.db
          .query("ingestionItems")
          .withIndex("by_writerId_and_sheetTab", (q) => q.eq("writerId", writer._id).eq("sheetTab", tab))
          .paginate({ cursor: args.itemCursor ?? null, numItems: BACKFILL_FINAL_PD_ITEMS_PAGE });
        for (const item of page.page) {
          if (item.category === "final_pd" && item.status !== "deleted" && item.status !== "rejected") {
            count += 1;
          }
        }
        if (!page.isDone) {
          await ctx.scheduler.runAfter(0, internal.ingestion.backfillWriterFinalPdCounts, {
            writerCursor: args.writerCursor,
            currentWriterId: writer._id,
            tab,
            itemCursor: page.continueCursor,
            runningCount: count,
            ...(args.startedFrom ? { startedFrom: args.startedFrom } : {}),
            restarts,
          });
          return { updated: 0, done: false };
        }
        if (tab === "review") {
          await ctx.scheduler.runAfter(0, internal.ingestion.backfillWriterFinalPdCounts, {
            writerCursor: args.writerCursor,
            currentWriterId: writer._id,
            tab: "approved",
            itemCursor: null,
            runningCount: count,
            ...(args.startedFrom ? { startedFrom: args.startedFrom } : {}),
            restarts,
          });
          return { updated: 0, done: false };
        }
        // Guard against intervening final-PD writes (such as an approval moving
        // a file from review to approved between steps) using the global
        // importFinalPdCounts revision counter, matching rebuildImportFinalPdCounts.
        const latestTotal = await collapseFinalPdTotalRows(ctx);
        if (
          args.startedFrom &&
          (latestTotal._id !== args.startedFrom.id || (latestTotal.revision ?? 0) !== args.startedFrom.revision)
        ) {
          if (restarts < FINAL_PD_REBUILD_MAX_RESTARTS) {
            await ctx.scheduler.runAfter(0, internal.ingestion.backfillWriterFinalPdCounts, {
              writerCursor: args.writerCursor,
              currentWriterId: writer._id,
              tab: "review",
              itemCursor: null,
              runningCount: 0,
              startedFrom: { id: latestTotal._id, revision: latestTotal.revision ?? 0 },
              restarts: restarts + 1,
            });
            return { updated: 0, done: false };
          }
          console.warn(
            "backfillWriterFinalPdCounts: final PDs kept changing while scanning writer; skipping stale write",
            { writerId: writer._id, restarts }
          );
          if (args.writerCursor !== null) {
            await ctx.scheduler.runAfter(0, internal.ingestion.backfillWriterFinalPdCounts, {
              writerCursor: args.writerCursor,
            });
            return { updated: 0, done: false };
          }
          return { updated: 0, done: true };
        }
        let updated = 0;
        if (writer.finalPdCount !== count) {
          await ctx.db.patch(writer._id, { finalPdCount: count });
          updated = 1;
        }
        if (args.writerCursor !== null) {
          await ctx.scheduler.runAfter(0, internal.ingestion.backfillWriterFinalPdCounts, {
            writerCursor: args.writerCursor,
          });
          return { updated, done: false };
        }
        return { updated, done: true };
      }
      if (args.writerCursor !== null) {
        await ctx.scheduler.runAfter(0, internal.ingestion.backfillWriterFinalPdCounts, {
          writerCursor: args.writerCursor,
        });
        return { updated: 0, done: false };
      }
      return { updated: 0, done: true };
    }

    const writersPage = await ctx.db
      .query("pdWriters")
      .paginate({ cursor: args.writerCursor, numItems: 1 });
    const nextCursor = writersPage.isDone ? null : writersPage.continueCursor;
    const writer = writersPage.page[0];
    if (!writer) return { updated: 0, done: true };

    const total = await collapseFinalPdTotalRows(ctx);
    // Convex allows at most one `.paginate()` per function execution, so hand
    // the writer off to the item-counting step in its own scheduled mutation.
    await ctx.scheduler.runAfter(0, internal.ingestion.backfillWriterFinalPdCounts, {
      writerCursor: nextCursor,
      currentWriterId: writer._id,
      tab: "review",
      itemCursor: null,
      runningCount: 0,
      startedFrom: { id: total._id, revision: total.revision ?? 0 },
      restarts: 0,
    });
    return { updated: 0, done: false };
  },
});

/**
 * Bounded, paginated one-off migration (2026-12-01) that schedules
 * `retierWriterBrainCopies` for every writer with a `staffRole` and no custom
 * `tier`, bringing pre-amendment Brain copies and waiting `brainCheckWriterRank`
 * values from old role defaults (0.8/0.5/0.2) to `DEFAULT_WRITER_WEIGHT` (0.7).
 */
export const retierUnassignedRoleWriters = internalMutation({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({ scheduled: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const page = await ctx.db.query("pdWriters").paginate({ cursor: args.cursor, numItems: 50 });
    let scheduled = 0;
    for (const writer of page.page) {
      if (storedWriterWeight(writer.tier) !== null || !writer.staffRole) continue;
      await ctx.scheduler.runAfter(0, internal.ingestion.retierWriterBrainCopies, {
        writerId: writer._id,
        cursor: null,
      });
      scheduled += 1;
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.ingestion.retierUnassignedRoleWriters, {
        cursor: page.continueCursor,
      });
    }
    return { scheduled, done: page.isDone };
  },
});

// ─── A file's text, for the file view (2026-11-17) ──────────────────────────

/** Characters the file view reads at a time. */
export const FILE_TEXT_PAGE_CHARS = 20_000;

const fileTextSourceValidator = v.object({
  textStorageId: v.optional(v.id("_storage")),
  preview: v.optional(v.string()),
  cutAtImport: v.boolean(),
});

const fileTextPageValidator = v.object({
  text: v.string(),
  start: v.number(),
  end: v.number(),
  total: v.number(),
  source: v.union(v.literal("full"), v.literal("preview"), v.literal("none")),
  cutAtImport: v.boolean(),
});

/** Where an Import file's text is, for the file view (with the caller's identity). */
export const sheetFileTextSource = internalQuery({
  args: { id: v.id("ingestionItems") },
  returns: v.union(v.null(), fileTextSourceValidator),
  handler: async (ctx, args) => {
    await assertAdmin(ctx);
    const item = await ctx.db.get(args.id);
    if (!item) return null;
    return definedFields({
      textStorageId: item.textStorageId,
      preview: await readIngestionItemText(ctx, item),
      cutAtImport: importTextCut(item),
    });
  },
});

/**
 * A page of an Import file's text for the file view (read only): up to
 * 20,000 characters from `start`, the whole length, and where it came from
 * (its whole text in storage, its preview only, or none). Admins only.
 */
export const sheetFileText = action({
  args: { id: v.id("ingestionItems"), start: v.optional(v.number()) },
  returns: v.union(v.null(), fileTextPageValidator),
  handler: async (ctx, args): Promise<Infer<typeof fileTextPageValidator> | null> => {
    const found: Infer<typeof fileTextSourceValidator> | null = await ctx.runQuery(internal.ingestion.sheetFileTextSource, {
      id: args.id,
    });
    if (!found) return null;
    let whole: string | null = null;
    if (found.textStorageId) {
      const blob = await ctx.storage.get(found.textStorageId);
      whole = blob ? await blob.text() : null;
    }
    const source = whole !== null ? ("full" as const) : found.preview?.trim() ? ("preview" as const) : ("none" as const);
    const text = whole ?? found.preview ?? "";
    const start = Math.min(Math.max(0, Math.floor(args.start ?? 0)), text.length);
    const end = Math.min(text.length, start + FILE_TEXT_PAGE_CHARS);
    return { text: text.slice(start, end), start, end, total: text.length, source, cutAtImport: found.cutAtImport };
  },
});

export const rejectItem = mutation({
  args: { itemId: v.id("ingestionItems"), note: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const item = await ctx.db.get(args.itemId);
    if (!item) throw new Error(ITEM_NOT_FOUND);
    if (item.status === "approved") throw new Error(ALREADY_APPROVED);
    if (item.status === "deleted") {
      throw new Error("Restore this item before rejecting it");
    }
    const { after } = await patchItem(ctx, item, {
      // A file rejected while it is still being read will never be read
      // now: its batch counts it as done, so the status line settles.
      ...(await finishBatchRead(ctx, item, false)),
      status: "rejected",
      pairStatus: undefined,
      reviewNote: args.note?.trim() || undefined,
      reviewedBy: admin,
      reviewedAt: Date.now(),
      updatedAt: Date.now(),
    });
    // The old group, and the new one if settling an old row moved it.
    await recomputeGroups(ctx, [after.pairGroupKey, item.pairGroupKey], ONE_ROW);
    return null;
  },
});

/** Why a staged item cannot be deleted, or null when it can (or already is). */
function removalRefusal(item: Doc<"ingestionItems">): string | null {
  if (item.status === "approved") return ALREADY_APPROVED;
  if (item.status === "deleted") return null;
  if (!canDelete(item.status)) return STILL_PROCESSING;
  return null;
}

/** The deleted state for an item: reversible, restoreItem puts the old status back. */
function removedFields(item: Doc<"ingestionItems">, admin: string): Partial<IngestionItemFields> {
  const now = Date.now();
  return {
    status: "deleted",
    pairStatus: undefined,
    deletedFromStatus: item.status as NonNullable<Doc<"ingestionItems">["deletedFromStatus"]>,
    deletedBy: admin,
    deletedAt: now,
    updatedAt: now,
  };
}

/** The status a deleted item goes back to, with its deletion cleared (restoreItem, the old page). */
function restoredFields(item: Doc<"ingestionItems">): Partial<IngestionItemFields> {
  return {
    status: item.deletedFromStatus ?? "pending_review",
    deletedFromStatus: undefined,
    deletedBy: undefined,
    deletedAt: undefined,
    updatedAt: Date.now(),
  };
}

/**
 * Remove a staged item from active review without touching OneDrive or an
 * approved Brain source. The explicit deleted state keeps this reversible;
 * the prior queue state is restored exactly by restoreItem.
 */
export const removeItem = mutation({
  args: { itemId: v.id("ingestionItems") },
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const item = await ctx.db.get(args.itemId);
    if (!item) throw new Error(ITEM_NOT_FOUND);
    const refusal = removalRefusal(item);
    if (refusal) throw new Error(refusal);
    if (item.status === "deleted") return null;
    const { after } = await patchItem(ctx, item, {
      // One its batch still waits for (rejected before it was read) is done.
      ...(await finishBatchRead(ctx, item, false)),
      ...removedFields(item, admin),
    });
    // The old group, and the new one if settling an old row moved it.
    await recomputeGroups(ctx, [after.pairGroupKey, item.pairGroupKey], ONE_ROW);
    return null;
  },
});

export const restoreItem = mutation({
  args: { itemId: v.id("ingestionItems") },
  handler: async (ctx, args) => {
    await assertAdmin(ctx);
    const item = await ctx.db.get(args.itemId);
    if (!item) throw new Error(ITEM_NOT_FOUND);
    if (item.status !== "deleted") throw new Error(ONLY_DELETED_RESTORE);
    const { after } = await patchItem(ctx, item, restoredFields(item));
    // The old group, and the new one if settling an old row moved it.
    await recomputeGroups(ctx, [after.pairGroupKey, item.pairGroupKey], ONE_ROW);
    return null;
  },
});

// ─── The Import page's batch calls (2026-11-11, phase 3b fixes) ─────────────
// setSheetLabels, removeItems and restoreItems take up to 100 files and never
// refuse the whole call for one file: each file they cannot change is left as
// it is and named in `skipped` with why (shared/importSheetRules.ts
// BatchSkipReason), and `changedIds` is exactly what the call changed. Only a
// call that is wrong in itself (more than 100 files, a value no file can take)
// is refused, before anything is written.

/** Files one Import page call may change, delete or put back. */
const SHEET_BATCH_MAX_FILES = 100;

/** Put-back files read again are spaced like the sync's PDFs (ingestionSync.ts PDF_READ_SPACING_MS). */
const PUT_BACK_READ_SPACING_MS = 2_000;

type BatchResult = Infer<typeof batchResultValidator>;

/** What one batch call changed and left, as it goes. */
function batchOutcome() {
  const changedIds: Array<Id<"ingestionItems">> = [];
  const skipped: BatchResult["skipped"] = [];
  return {
    changed: (id: Id<"ingestionItems">) => changedIds.push(id),
    skip: (id: Id<"ingestionItems">, reason: BatchSkipReason) => skipped.push({ id, reason }),
    result: (): BatchResult => ({ changed: changedIds.length, changedIds, skipped }),
  };
}

/**
 * The ids of one Import page batch, once each; refuses more than the
 * batch limit with `tooMany`. Refusals here are ConvexErrors so the page
 * can show their words (a plain Error's message never reaches a deployed page).
 */
function batchIds(ids: Array<Id<"ingestionItems">>, tooMany: string): Array<Id<"ingestionItems">> {
  const unique = [...new Set(ids)];
  if (unique.length > SHEET_BATCH_MAX_FILES) domainError("INVALID_INPUT", tooMany);
  return unique;
}

/** Why removeItems leaves a file as it is, or null when it deletes it (removeItem's rules). */
function removalSkip(item: Doc<"ingestionItems"> | null): BatchSkipReason | null {
  if (!item) return "missing";
  if (item.status === "approved") return "approved";
  if (item.status === "deleted") return "already_deleted";
  if (!canDelete(item.status)) return "being_read";
  return null;
}

/**
 * Delete up to 100 files from the Import page (2026-11-11, phase 3b), with
 * removeItem's rules: a file that is missing, approved, already deleted or
 * still being read is skipped with its reason, and the rest are deleted.
 * Counts move through patchItem; pairing for every group touched is scheduled.
 */
export const removeItems = mutation({
  args: { ids: v.array(v.id("ingestionItems")) },
  returns: batchResultValidator,
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const ids = batchIds(args.ids, `Delete up to ${SHEET_BATCH_MAX_FILES} files at a time.`);
    const outcome = batchOutcome();
    const groups = new Set<string>();
    for (const id of ids) {
      const item = await ctx.db.get(id);
      const skip = removalSkip(item);
      if (skip || !item) {
        outcome.skip(id, skip ?? "missing");
        continue;
      }
      const { after } = await patchItem(ctx, item, {
        // One its batch still waits for (rejected before it was read) is done.
        ...(await finishBatchRead(ctx, item, false)),
        ...removedFields(item, admin),
      });
      groups.add(after.pairGroupKey);
      groups.add(item.pairGroupKey);
      outcome.changed(id);
    }
    await recomputeGroups(ctx, groups, MANY_ROWS);
    return outcome.result();
  },
});

/**
 * Soft-delete up to 100 staged ("To review") files belonging to one company
 * band or one category section inside a company band. Files currently being
 * read are skipped; callers pass `nextCursor` while `hasMore` is true so large
 * bands or bands with 100+ being-read rows scan past skipped items cleanly
 * without double-counting or exceeding the batch write bound. Admin only.
 */
export const removeGroupItems = mutation({
  args: {
    companyKey: v.string(),
    category: v.optional(ingestionCategoryValidator),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.object({
    changedIds: v.array(v.id("ingestionItems")),
    skippedBeingRead: v.number(),
    skippedIds: v.array(v.id("ingestionItems")),
    hasMore: v.boolean(),
    nextCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const key = args.companyKey === NO_COMPANY_KEY ? undefined : args.companyKey;
    const page = args.category
      ? await ctx.db
          .query("ingestionItems")
          .withIndex("by_sheetTab_and_companyKey_and_sheetSection_and_sortKey", (q) =>
            q.eq("sheetTab", "review").eq("companyKey", key).eq("sheetSection", args.category!)
          )
          .paginate({ numItems: SHEET_BATCH_MAX_FILES, cursor: args.cursor ?? null })
      : await ctx.db
          .query("ingestionItems")
          .withIndex("by_sheetTab_and_companyKey", (q) =>
            q.eq("sheetTab", "review").eq("companyKey", key)
          )
          .paginate({ numItems: SHEET_BATCH_MAX_FILES, cursor: args.cursor ?? null });
    const changedIds: Array<Id<"ingestionItems">> = [];
    const skippedIds: Array<Id<"ingestionItems">> = [];
    const groups = new Set<string>();
    for (const item of page.page) {
      const skip = removalSkip(item);
      if (skip) {
        if (skip === "being_read") skippedIds.push(item._id);
        continue;
      }
      const { after } = await patchItem(ctx, item, {
        ...(await finishBatchRead(ctx, item, false)),
        ...removedFields(item, admin),
      });
      groups.add(after.pairGroupKey);
      groups.add(item.pairGroupKey);
      changedIds.push(item._id);
    }
    if (groups.size > 0) await recomputeGroups(ctx, groups, MANY_ROWS);
    return {
      changedIds,
      skippedBeingRead: skippedIds.length,
      skippedIds,
      hasMore: !page.isDone,
      nextCursor: page.isDone ? null : page.continueCursor,
    };
  },
});

/** Why restoreItems leaves a file as it is, or null when it puts it back (canPutBack). */
function putBackSkip(item: Doc<"ingestionItems"> | null): BatchSkipReason | null {
  if (!item) return "missing";
  const deletedReason = deletedReasonFor(item);
  if (deletedReason === "removed_in_onedrive") return "removed_in_onedrive";
  if (!canPutBack({ status: item.status, deletedReason })) return "not_on_tab";
  return null;
}

/**
 * The status a put-back file takes on To review, so it is never stranded:
 * - deleted while waiting for review or after it could not be read: that status;
 * - otherwise (rejected, now or before it was deleted, so the status it had
 *   before is not known), from what it holds: text read from it, or bytes
 *   with a reading note but no text (a scan), waits for review; an error from
 *   reading means it could not be read; bytes stored but never read go back
 *   to be read ("fetched", and extractUploadedItem is scheduled, as for an
 *   upload); nothing stored goes back to "discovered", which the next
 *   OneDrive sync fetches and reads (takeUnprocessedItems).
 */
function putBackStatus(item: Doc<"ingestionItems">): "pending_review" | "failed" | "fetched" | "discovered" {
  const from = item.status === "deleted" ? item.deletedFromStatus : undefined;
  if (from === "pending_review" || from === "failed") return from;
  if (hasReadText(item)) return "pending_review";
  if (item.error !== undefined) return "failed";
  if (item.storageId !== undefined) return item.extractNote !== undefined ? "pending_review" : "fetched";
  return "discovered";
}

/** A put-back file: on To review again, its deletion and any rejection undone. */
function putBackFields(item: Doc<"ingestionItems">): Partial<IngestionItemFields> {
  return {
    status: putBackStatus(item),
    deletedFromStatus: undefined,
    deletedBy: undefined,
    deletedAt: undefined,
    reviewNote: undefined,
    reviewedBy: undefined,
    reviewedAt: undefined,
    updatedAt: Date.now(),
  };
}

/**
 * Put back up to 100 files on the Deleted tab (2026-11-11, phase 3b; the
 * Undo after a delete and "Put back"): each returns to To review in the
 * state its data calls for (putBackStatus), a file to be read again is
 * handed to extraction, a few seconds apart. A file that is missing, not on
 * the Deleted tab, or removed in OneDrive is skipped with its reason. The
 * old page's restoreItem still returns a file to the status it was deleted from.
 */
export const restoreItems = mutation({
  args: { ids: v.array(v.id("ingestionItems")) },
  returns: batchResultValidator,
  handler: async (ctx, args) => {
    await assertAdmin(ctx);
    const ids = batchIds(args.ids, `Put back up to ${SHEET_BATCH_MAX_FILES} files at a time.`);
    const outcome = batchOutcome();
    const groups = new Set<string>();
    let reads = 0;
    for (const id of ids) {
      const item = await ctx.db.get(id);
      const skip = putBackSkip(item);
      if (skip || !item) {
        outcome.skip(id, skip ?? "missing");
        continue;
      }
      const { after } = await patchItem(ctx, item, putBackFields(item));
      if (after.status === "fetched") {
        await scheduleRead(ctx, id, reads * PUT_BACK_READ_SPACING_MS);
        reads += 1;
      }
      groups.add(after.pairGroupKey);
      groups.add(item.pairGroupKey);
      outcome.changed(id);
    }
    await recomputeGroups(ctx, groups, MANY_ROWS);
    return outcome.result();
  },
});

/**
 * The company name a typed one is stored as (2026-11-11, phase 3b fixes): an
 * existing company's own spelling wins, so typing "cedarline systems" or
 * "Cédarline Systems" files into Cedarline Systems and never renames it. The
 * active company with the typed name's key first, then a band with that key
 * on any tab (its display name), then the name projects give a company with
 * no company row; only a key that matches nothing keeps the typed name, as
 * labelPatchFields cleaned it (trimmed, inner spaces collapsed).
 */
async function companyNameToStore(ctx: MutationCtx, typed: string): Promise<string> {
  const key = dashboardCompanyKey(typed);
  const company = await activeClientForKey(ctx, key);
  if (company) return company.name;
  for (const tab of ["review", "approved", "deleted"] as const) {
    const band = await importCompanyRow(ctx, tab, key);
    if (band && band.displayName.trim()) return band.displayName;
  }
  const projects = await dashboardCompanyForKey(ctx, key);
  if (projects && projects.projectCount > 0 && projects.clientName.trim()) return projects.clientName;
  return typed;
}

/**
 * Change labels on up to 100 files of the review tab (2026-11-11, phase 2;
 * per file since the phase 3b fixes). Each file gets the patch's labels that
 * apply to it (shared/importSheetRules.ts labelApplies, judged by the
 * category it has after the change, the rule the page offers by); a file to
 * which none apply, or that is no longer on To review or no longer exists,
 * is skipped with its reason. A patch wrong in itself (an unknown science
 * code, a bad version) refuses the whole call before anything is written.
 * Each label set is marked in editedLabels, so a later move or new copy on
 * the drive keeps it. The row is settled (docKind, company key, fiscal year,
 * pairing key and sheet fields follow), the company counts move through
 * patchItem, and pairing for the groups the files left and joined is
 * scheduled (recomputePairs, two groups a run), so a 100-file edit never
 * reads whole pair groups in this transaction. A file a person makes a final
 * PD gets the science code its stored text preview gives, if it has none. A
 * company typed is stored in an existing company's spelling
 * (companyNameToStore). Its refusals are ConvexErrors, so the page can show
 * their words.
 */
export const setSheetLabels = mutation({
  args: {
    ids: v.array(v.id("ingestionItems")),
    patch: sheetLabelPatchValidator,
  },
  returns: batchResultValidator,
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const ids = batchIds(args.ids, `Change up to ${SHEET_BATCH_MAX_FILES} files at a time.`);
    const outcome = batchOutcome();
    if (ids.length === 0) return outcome.result();
    const { fields, labels, writer } = labelPatchFields(args.patch);
    if (fields.clientName !== undefined) fields.clientName = await companyNameToStore(ctx, fields.clientName);
    if (writer) {
      // 2026-11-16: a writer set on these files alone (it wins for them).
      const chosen = await writerForChoice(ctx, writer, { by: admin });
      fields.writerId = chosen._id;
      fields.writerName = await writerLabel(ctx, chosen);
    }

    const groups = new Set<string>();
    for (const id of ids) {
      const item = await ctx.db.get(id);
      if (!item) {
        outcome.skip(id, "missing");
        continue;
      }
      if (sheetTabForStatus(item.status) !== "review") {
        outcome.skip(id, "not_on_tab");
        continue;
      }
      const { _id, _creationTime, ...stored } = item;
      const category = item.category ?? settleItem(stored).category ?? "unknown";
      const applying = labels.filter((label) =>
        labelApplies(label, { status: item.status, category }, fields.category ?? category)
      );
      if (applying.length === 0) {
        outcome.skip(id, "does_not_apply");
        continue;
      }
      const patch: Partial<IngestionItemFields> = {
        ...fieldsForLabels(fields, applying),
        editedLabels: mergeEditedLabels(item.editedLabels, applying),
      };
      if (patch.category !== undefined && patch.category !== item.category) {
        // The file name is read for the category the person chose: a
        // scheme-named PD kept in a supporting folder gives its number,
        // version and initials once it is made a final PD (labels a person
        // set stay). Also backfill company and FYE from the filename if missing.
        const read = pathFieldsFor(item.path, item.name, { ...item, ...patch });
        patch.pdNumber = read.pdNumber;
        patch.versionCode = read.versionCode;
        patch.versionNumber = read.versionNumber;
        patch.writerInitials = read.writerInitials;
        patch.reviewerInitials = read.reviewerInitials;
        patch.reviewerInProgress = read.reviewerInProgress;
        patch.clientInitials = read.clientInitials;
        patch.financialInitials = read.financialInitials;
        patch.initialsGroups = read.initialsGroups;
        patch.pdTitle = read.pdTitle;
        if (
          patch.category === "final_pd" ||
          patch.category === "review_copy" ||
          patch.category === "draft"
        ) {
          const edited = new Set(item.editedLabels ?? []);
          if (
            patch.clientName === undefined &&
            (!item.clientName || item.companyKey === NO_COMPANY_KEY) &&
            !edited.has("company") &&
            read.clientName
          ) {
            patch.clientName = read.clientName;
          }
          if (
            patch.fiscalYearEnd === undefined &&
            item.fiscalYearEnd === undefined &&
            !edited.has("fiscalYearEnd") &&
            read.fiscalYearEnd !== undefined
          ) {
            patch.fiscalYearEnd = read.fiscalYearEnd;
            patch.fiscalYearEndAssumed = read.fiscalYearEndAssumed;
          }
        }
        if (patch.category !== "final_pd") {
          patch.promotedFromDraft = undefined;
        }
      }
      const nextCategory = patch.category ?? category;
      const nextVersionCode = "versionCode" in patch ? patch.versionCode : item.versionCode;
      const canCarryPromotion =
        nextCategory === "final_pd" && (nextVersionCode === "R" || nextVersionCode === "W");
      if (!canCarryPromotion && (patch.promotedFromDraft !== undefined || item.promotedFromDraft !== undefined)) {
        patch.promotedFromDraft = undefined;
      }
      if (patch.category === "final_pd" && item.category !== "final_pd") {
        // Extraction reads the code only for a file that was a final PD then.
        Object.assign(patch, await previewScienceCodeForItem(ctx, item._id, settleItem({ ...stored, ...patch })));
      }
      const result = await patchItem(ctx, item, patch, { touch: true });
      if (!result.changed) continue;
      if (item.promotedFromDraft !== true && result.after.promotedFromDraft === true) {
        await ctx.db.insert("importFileEvents", {
          itemId: id,
          action: "promote_draft",
          userId: admin,
          at: Date.now(),
        });
      }
      outcome.changed(id);
      for (const key of pairGroupsTouched(item, result.after)) groups.add(key);
    }
    await recomputeGroups(ctx, groups, MANY_ROWS);
    return outcome.result();
  },
});

// ─── Reviewers and "Reviewed by CRA" (2026-11-17) ──────────────────────────

/** Why a file was left out of a reviewer or CRA change: missing, approved, still being read, or it does not take it. */
function reviewerSkip(
  item: Doc<"ingestionItems"> | null,
  applies: (row: { status: Doc<"ingestionItems">["status"]; category: IngestionCategory }) => boolean
): BatchSkipReason | null {
  if (!item) return "missing";
  if (item.status === "approved") return "approved";
  if (isBeingRead(item.status)) return "being_read";
  const category = item.category ?? "unknown";
  return applies({ status: item.status, category }) ? null : "does_not_apply";
}

/**
 * Sets the reviewer of up to 100 files alone (2026-11-17: a file's own
 * Reviewer cell, when its reviewer does not follow its initials, or the
 * selection bar): a team member, a writer, or a typed name, as the writer
 * picker gives (writerForChoice). Admin only. It wins for those files
 * (reviewerSource "person"): a pick for their initials, a change of a
 * member's initials and a later read never move it. Read final PDs, drafts
 * and review copies on To review, and those on Deleted
 * (shared/importSheetRules.ts reviewerApplies); every other file is skipped
 * with its reason. A file that already has that reviewer from a person is
 * in neither list. Counts move through patchItem.
 */
export const setFileReviewers = mutation({
  args: { ids: v.array(v.id("ingestionItems")), reviewer: writerChoiceValidator },
  returns: batchResultValidator,
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const ids = batchIds(args.ids, `Change up to ${SHEET_BATCH_MAX_FILES} files at a time.`);
    const outcome = batchOutcome();
    if (ids.length === 0) return outcome.result();
    const chosen = await writerForChoice(ctx, args.reviewer, { by: admin });
    for (const id of ids) {
      const item = await ctx.db.get(id);
      const skip = reviewerSkip(item, reviewerApplies);
      if (skip || !item) {
        outcome.skip(id, skip ?? "missing");
        continue;
      }
      const result = await patchItem(
        ctx,
        item,
        {
          reviewerId: chosen._id,
          reviewerSource: "person",
          reviewerBeforePick: undefined,
          reviewerInProgress: undefined,
        },
        { touch: true }
      );
      if (result.changed) outcome.changed(id);
    }
    return outcome.result();
  },
});

const MAX_EXTRA_INITIALS = 5;

function cleanSlotInitials(value: string | null | undefined, current: string | undefined): string | undefined {
  if (value === undefined) return current;
  if (value === null) return undefined;
  const cleaned = savedInitials(value);
  if (cleaned === null) domainError("INVALID_INPUT", INITIALS_RULE);
  return cleaned || undefined;
}

function cleanExtraInitialsList(
  values: readonly string[] | null | undefined,
  current: readonly string[] | undefined,
  primary: string | undefined
): string[] | undefined {
  const source = values === undefined ? current : values === null ? undefined : values;
  if (!source || source.length === 0) return undefined;
  const result: string[] = [];
  const seen = new Set<string>(primary ? [primary] : []);
  for (const raw of source) {
    const cleaned = savedInitials(raw);
    if (cleaned === null) domainError("INVALID_INPUT", INITIALS_RULE);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
    if (result.length > MAX_EXTRA_INITIALS) {
      domainError("INVALID_INPUT", `Use up to ${MAX_EXTRA_INITIALS} additional initials per role.`);
    }
  }
  return result.length > 0 ? result : undefined;
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

/**
 * Reassigns the 4 positional initial slots (writer, reviewer, client,
 * financial), optional coWriterInitials / extraClientInitials, and optional
 * reviewerInProgress flag on a single staged PD file. Admin only. Preserves
 * manual slot choices across future re-reads via "initialsSlots" in
 * editedLabels, and re-resolves writer/reviewer whenever their primary
 * initials slot changes.
 */
export const reassignFileInitials = mutation({
  args: {
    id: v.id("ingestionItems"),
    writerInitials: v.optional(v.union(v.string(), v.null())),
    reviewerInitials: v.optional(v.union(v.string(), v.null())),
    clientInitials: v.optional(v.union(v.string(), v.null())),
    financialInitials: v.optional(v.union(v.string(), v.null())),
    coWriterInitials: v.optional(v.union(v.array(v.string()), v.null())),
    extraClientInitials: v.optional(v.union(v.array(v.string()), v.null())),
    dropUnassignedInitials: v.optional(v.array(v.string())),
    reviewerInProgress: v.optional(v.boolean()),
  },
  returns: v.object({ changed: v.boolean() }),
  handler: async (ctx, args) => {
    await assertAdmin(ctx);
    const item = await ctx.db.get(args.id);
    if (!item) domainError("NOT_FOUND", ITEM_NOT_FOUND);
    if (sheetTabForStatus(item.status) !== "review") {
      domainError("INVALID_INPUT", "Only files on To review can reassign initials.");
    }
    if (isBeingRead(item.status)) {
      domainError("INVALID_INPUT", "Wait until this file finishes reading.");
    }
    const nextWriter = cleanSlotInitials(args.writerInitials, item.writerInitials);
    const nextReviewer = cleanSlotInitials(args.reviewerInitials, item.reviewerInitials);
    const nextClient = cleanSlotInitials(args.clientInitials, item.clientInitials);
    const nextFinancial = cleanSlotInitials(args.financialInitials, item.financialInitials);
    const nextCoWriters = cleanExtraInitialsList(args.coWriterInitials, item.coWriterInitials, nextWriter);
    const nextExtraClients = cleanExtraInitialsList(args.extraClientInitials, item.extraClientInitials, nextClient);
    const nextInProgress =
      nextReviewer === undefined
        ? undefined
        : args.reviewerInProgress !== undefined
          ? args.reviewerInProgress
            ? true
            : undefined
          : item.reviewerInProgress;

    const writerChanged = nextWriter !== item.writerInitials;
    const reviewerChanged = nextReviewer !== item.reviewerInitials;
    const slotsChanged =
      writerChanged ||
      reviewerChanged ||
      nextClient !== item.clientInitials ||
      nextFinancial !== item.financialInitials ||
      !sameStringArray(nextCoWriters, item.coWriterInitials) ||
      !sameStringArray(nextExtraClients, item.extraClientInitials);
    const presentSlots = [
      nextWriter,
      ...(nextCoWriters ?? []),
      nextReviewer,
      nextClient,
      ...(nextExtraClients ?? []),
      nextFinancial,
    ].filter((value): value is string => Boolean(value));

    const previousSlotSet = new Set(
      [
        item.writerInitials,
        ...(item.coWriterInitials ?? []),
        item.reviewerInitials,
        item.clientInitials,
        ...(item.extraClientInitials ?? []),
        item.financialInitials,
      ]
        .filter((value): value is string => Boolean(value))
        .map((value) => value.toUpperCase())
    );
    const nextSlotSet = new Set(presentSlots.map((value) => value.toUpperCase()));
    const droppedSet = new Set<string>();
    for (const raw of args.dropUnassignedInitials ?? []) {
      const cleaned = savedInitials(raw);
      if (cleaned === null) domainError("INVALID_INPUT", INITIALS_RULE);
      if (cleaned) droppedSet.add(cleaned.toUpperCase());
    }
    const preservedUnassigned: string[] = [];
    const seenUnassigned = new Set<string>();
    for (const group of item.initialsGroups ?? []) {
      const key = group.toUpperCase();
      if (previousSlotSet.has(key) || nextSlotSet.has(key) || droppedSet.has(key) || seenUnassigned.has(key)) {
        continue;
      }
      seenUnassigned.add(key);
      preservedUnassigned.push(group);
    }
    const combinedGroups = [...presentSlots, ...preservedUnassigned];
    const nextInitialsGroups =
      combinedGroups.length >= 3 || preservedUnassigned.length > 0 ? combinedGroups : undefined;
    const groupsChanged = slotsChanged || droppedSet.size > 0;

    const baseEdited = writerChanged
      ? (item.editedLabels ?? []).filter((label) => label !== "writerName")
      : item.editedLabels;
    const patch: Partial<IngestionItemFields> = {
      writerInitials: nextWriter,
      reviewerInitials: nextReviewer,
      reviewerInProgress: nextInProgress,
      clientInitials: nextClient,
      financialInitials: nextFinancial,
      coWriterInitials: nextCoWriters,
      extraClientInitials: nextExtraClients,
      initialsGroups: groupsChanged ? nextInitialsGroups : item.initialsGroups,
      editedLabels: mergeEditedLabels(baseEdited, ["initialsSlots"]),
    };
    if (writerChanged) {
      patch.writerName = undefined;
      patch.writerId = undefined;
      patch.writerNameSource = undefined;
      patch.writerBeforePick = undefined;
    }
    if (reviewerChanged) {
      patch.reviewerId = undefined;
      patch.reviewerSource = undefined;
      patch.reviewerBeforePick = undefined;
    }
    const result = await patchItem(ctx, item, patch, { touch: true });
    return { changed: result.changed };
  },
});

/**
 * Marks up to 100 final PDs as reviewed by CRA, or clears the mark
 * (2026-11-17). Admin only, by hand only: no AI path sets it, and it is
 * never written into any craOutcome field (that one steers retrieval).
 * Final PDs on To review that were read, and final PDs on Deleted
 * (craReviewedApplies); every other file is skipped with its reason. Who
 * set it and when are kept with it; clearing takes all three away.
 */
export const setCraReviewed = mutation({
  args: { ids: v.array(v.id("ingestionItems")), reviewed: v.boolean() },
  returns: batchResultValidator,
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const ids = batchIds(args.ids, `Change up to ${SHEET_BATCH_MAX_FILES} files at a time.`);
    const outcome = batchOutcome();
    const now = Date.now();
    for (const id of ids) {
      const item = await ctx.db.get(id);
      const skip = reviewerSkip(item, craReviewedApplies);
      if (skip || !item) {
        outcome.skip(id, skip ?? "missing");
        continue;
      }
      if ((item.craReviewed === true) === args.reviewed) continue;
      const patch: Partial<IngestionItemFields> = args.reviewed
        ? { craReviewed: true, craReviewedBy: admin, craReviewedAt: now }
        : { craReviewed: undefined, craReviewedBy: undefined, craReviewedAt: undefined };
      const result = await patchItem(ctx, item, patch, { touch: true });
      if (result.changed) outcome.changed(id);
    }
    return outcome.result();
  },
});

// ─── Writers from initials (2026-11-12, 2026-11-16) ──────────────────────────
// A final PD's file name gives its writer's initials ("T2.KT"). Since
// 2026-11-16 (docs/product-domain.md) a file whose name has them takes a
// person's pick for them for the whole firm (pdWriterPicks) when there is
// one; otherwise, only while it has no writer, the check
// (convex/lib/teamRoster.ts writerForInitials) fills it: the one team
// member whose saved initials they are, else the one writer the check made
// from them, else a new one ("KT"); when they could be more than one
// person the file has no writer and shows "Choose writer". The freeze
// rule: once a file has a writer it moves only on a pick (and its Undo), a
// person setting it on the file, or a change of its own initials; never on
// a change of a member's initials or an edit to the file. When a person
// chooses a writer on a file whose writer follows its initials, that choice
// is a pick: "KT is Kim Tran" for the whole firm, with Undo, which puts
// every file back exactly as it was. A writer set on one file still wins
// for that file. When the facts change, the files on To
// review and Deleted with the initials are settled again in pages (files
// following a pick move, files with no writer are filled); approved files
// keep their writer.

/** Files one run of a writer match settles before it schedules the rest. */
const WRITER_MATCH_BATCH = 100;

/** The tabs a match walks, To review first. Approved files keep what they were approved as. */
const WRITER_MATCH_TABS = ["review", "deleted"] as const;
type WriterMatchTab = (typeof WRITER_MATCH_TABS)[number];
const writerMatchTabValidator = v.union(v.literal("review"), v.literal("deleted"));

/**
 * Which initials a walk follows (2026-11-17): the files whose name gave
 * them as the writer's, or as the reviewer's. A pick names a person, so it
 * moves both.
 */
type WriterMatchRole = "writer" | "reviewer";
const writerMatchRoleValidator = v.union(v.literal("writer"), v.literal("reviewer"));

/** A walk's steps in order: To review for both roles, then Deleted for both. */
const WRITER_MATCH_PHASES: ReadonlyArray<{ role: WriterMatchRole; tab: WriterMatchTab }> = [
  { role: "writer", tab: "review" },
  { role: "reviewer", tab: "review" },
  { role: "writer", tab: "deleted" },
  { role: "reviewer", tab: "deleted" },
];

/**
 * One page of the files on `tab` whose name gave `initials` for `role`,
 * each settled again (patchItem settles both the writer and the reviewer:
 * a file following a pick takes it, a file with none is filled, a file
 * with one from the check keeps it). Counts move through patchItem;
 * pairing does not read the writer, but a row written for the first time
 * since the labels may move group, so the groups touched are recomputed.
 */
async function applyWriterPage(
  ctx: MutationCtx,
  initials: string,
  phase: { role: WriterMatchRole; tab: WriterMatchTab },
  cursor: string | null
): Promise<{ changed: number; isDone: boolean; continueCursor: string }> {
  const { role, tab } = phase;
  const page =
    role === "writer"
      ? await ctx.db
          .query("ingestionItems")
          .withIndex("by_sheetTab_and_writerInitials", (q) => q.eq("sheetTab", tab).eq("writerInitials", initials))
          .paginate({ cursor, numItems: WRITER_MATCH_BATCH })
      : await ctx.db
          .query("ingestionItems")
          .withIndex("by_sheetTab_and_reviewerInitials", (q) => q.eq("sheetTab", tab).eq("reviewerInitials", initials))
          .paginate({ cursor, numItems: WRITER_MATCH_BATCH });
  let changed = 0;
  const groups = new Set<string>();
  for (const item of page.page) {
    if (!(role === "writer" ? followsRememberedWriter(item) : followsRememberedReviewer(item))) continue;
    const result = await patchItem(ctx, item, {}, { touch: true });
    if (!result.changed) continue;
    changed += 1;
    for (const key of pairGroupsTouched(item, result.after)) groups.add(key);
  }
  await recomputeGroups(ctx, groups, MANY_ROWS);
  return { changed, isDone: page.isDone, continueCursor: page.continueCursor };
}

/**
 * The first 100 files on To review whose reviewer initials these are,
 * settled again (matchWriterInitials, which has paginated once already).
 * `more` when there are others after them.
 */
async function applyReviewerFirstFiles(ctx: MutationCtx, initials: string): Promise<{ changed: number; more: boolean }> {
  const items = await ctx.db
    .query("ingestionItems")
    .withIndex("by_sheetTab_and_reviewerInitials", (q) => q.eq("sheetTab", "review").eq("reviewerInitials", initials))
    .take(WRITER_MATCH_BATCH + 1);
  let changed = 0;
  const groups = new Set<string>();
  for (const item of items.slice(0, WRITER_MATCH_BATCH)) {
    if (!followsRememberedReviewer(item)) continue;
    const result = await patchItem(ctx, item, {}, { touch: true });
    if (!result.changed) continue;
    changed += 1;
    for (const key of pairGroupsTouched(item, result.after)) groups.add(key);
  }
  await recomputeGroups(ctx, groups, MANY_ROWS);
  return { changed, more: items.length > WRITER_MATCH_BATCH };
}

/** The step after `phase`, or null at the end of the walk. */
function nextWriterPhase(phase: { role: WriterMatchRole; tab: WriterMatchTab }) {
  const at = WRITER_MATCH_PHASES.findIndex((entry) => entry.role === phase.role && entry.tab === phase.tab);
  return WRITER_MATCH_PHASES[at + 1] ?? null;
}

/** Schedules the rest of a match's walk: the next page of this step, else the next step. */
async function continueWriterMatch(
  ctx: MutationCtx,
  initials: string,
  phase: { role: WriterMatchRole; tab: WriterMatchTab },
  page: { isDone: boolean; continueCursor: string }
): Promise<void> {
  const next = page.isDone ? nextWriterPhase(phase) : phase;
  if (next === null) return;
  await ctx.scheduler.runAfter(0, internal.ingestion.applyWriterInitials, {
    initials,
    tab: next.tab,
    role: next.role,
    cursor: page.isDone ? null : page.continueCursor,
  });
}

/**
 * Says which writer some initials are, for the whole firm (2026-11-16: a
 * pdWriterPicks row), or with `writer` null takes the pick away (Undo).
 * Admin only. `writer` is a team member, a writer, or a typed name (a
 * writer with no login and that name; the pick carries the initials). Every
 * file with those initials whose writer no person set on the file follows
 * the pick, whatever writer it had, and remembers that writer
 * (writerBeforePick); when the pick goes, each file gets exactly the writer
 * it had before (or, if it had none, what the check gives), so a pick then
 * its Undo leaves every file as it was. Since 2026-11-17 the pick names a
 * person, so it applies to reviewers too: every file whose reviewer
 * initials they are, and whose reviewer no person set on the file, follows
 * it the same way (reviewerBeforePick), and the Undo gives each its
 * reviewer back exactly. The first 100 files with the initials as the
 * writer's on To review follow in this call, then, when those were all,
 * the first 100 with them as the reviewer's (applyReviewerFirstFiles); the
 * rest of To review, then Deleted, follow in scheduled runs of 100. Returns the writer and its
 * label, the pick before as a choice an Undo can send back (it still works
 * when that writer was a bare one that has been removed since), how many
 * files changed now, and whether more To review files are still to follow.
 * Refusals are ConvexErrors.
 */
export const matchWriterInitials = mutation({
  args: { initials: v.string(), writer: v.union(writerChoiceValidator, v.null()) },
  returns: v.object({
    initials: v.string(),
    writerId: v.union(v.id("pdWriters"), v.null()),
    writerName: v.union(v.string(), v.null()),
    previous: v.union(writerChoiceValidator, v.null()),
    changed: v.number(),
    more: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const initials = writerInitialsKey(args.initials);
    if (initials === null) domainError("INVALID_INPUT", "Initials are two or three letters, such as KT.");
    const chosen = args.writer === null ? null : await writerForChoice(ctx, args.writer, { by: admin });
    const pick = await writerPick(ctx, initials);
    const before = pick ? await liveWriter(ctx, pick.writerId) : null;
    const previous = before ? choiceForUndo(before) : null;
    if (chosen === null) {
      if (pick) await ctx.db.delete(pick._id);
    } else if (!pick) {
      await ctx.db.insert("pdWriterPicks", { initials, writerId: chosen._id, setBy: admin, updatedAt: Date.now() });
    } else if (pick.writerId !== chosen._id) {
      await ctx.db.patch(pick._id, { writerId: chosen._id, setBy: admin, updatedAt: Date.now() });
    }
    forgetWriterMatches(ctx);
    // To review now: the writers' first page, then, when that was all of
    // them, the first 100 files with the initials as the reviewer's. One
    // function may paginate once, so those are read with take, and the
    // reviewers' scheduled walk starts from the first page again (the
    // files done here change nothing then).
    const page = await applyWriterPage(ctx, initials, WRITER_MATCH_PHASES[0], null);
    let changed = page.changed;
    let more = !page.isDone;
    if (page.isDone) {
      const reviewed = await applyReviewerFirstFiles(ctx, initials);
      changed += reviewed.changed;
      more = reviewed.more;
    }
    await continueWriterMatch(ctx, initials, WRITER_MATCH_PHASES[0], page);
    return {
      initials,
      writerId: chosen?._id ?? null,
      writerName: chosen ? await writerLabel(ctx, chosen) : null,
      previous,
      changed,
      more,
    };
  },
});

/**
 * The rest of a match's walk (matchWriterInitials), and the walk after any
 * other change of the facts for some initials (users.setUserInitials, a
 * writer linked or unlinked, a pick deleted with its writer): one page,
 * then it schedules the next. Under the freeze rule it moves only files
 * that follow a pick, and fills only files with no writer or reviewer yet
 * (for example initials two people shared, once only one member has them).
 * `role` (2026-11-17): which initials the page follows; absent is the
 * writer's, and a walk started for the writer goes on to the reviewer.
 */
export const applyWriterInitials = internalMutation({
  args: {
    initials: v.string(),
    tab: writerMatchTabValidator,
    role: v.optional(writerMatchRoleValidator),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({ changed: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const initials = writerInitialsKey(args.initials);
    if (initials === null) return { changed: 0, done: true };
    const phase = { role: args.role ?? "writer", tab: args.tab };
    // The facts as they are now: a later pick or an Undo meanwhile wins.
    const page = await applyWriterPage(ctx, initials, phase, args.cursor);
    await continueWriterMatch(ctx, initials, phase, page);
    return { changed: page.changed, done: page.isDone && nextWriterPhase(phase) === null };
  },
});

/**
 * One page of a writer's files on To review or Deleted, written again
 * (2026-11-16) after the writer was renamed, linked or unlinked, or took
 * or lost a name from a PD (withDocumentName): a file a
 * person set takes the writer's new label as its stored name, and every
 * file is settled again. Approved files keep the name they were approved
 * with (the sheet shows the writer's label as it is now anyway). Then it
 * schedules the next page, else the next tab. Bounded: 100 files a run.
 */
export const refreshWriterFiles = internalMutation({
  args: {
    writerId: v.id("pdWriters"),
    tab: writerMatchTabValidator,
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({ changed: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const writer = await liveWriter(ctx, args.writerId);
    if (!writer) return { changed: 0, done: true };
    const label = await writerLabel(ctx, writer);
    const page = await ctx.db
      .query("ingestionItems")
      .withIndex("by_writerId_and_sheetTab", (q) => q.eq("writerId", args.writerId).eq("sheetTab", args.tab))
      .paginate({ cursor: args.cursor, numItems: WRITER_MATCH_BATCH });
    let changed = 0;
    const groups = new Set<string>();
    for (const item of page.page) {
      const result = await patchItem(ctx, item, { writerName: label }, { touch: true });
      if (!result.changed) continue;
      changed += 1;
      for (const key of pairGroupsTouched(item, result.after)) groups.add(key);
    }
    await recomputeGroups(ctx, groups, MANY_ROWS);
    const next = page.isDone ? WRITER_MATCH_TABS[WRITER_MATCH_TABS.indexOf(args.tab) + 1] : args.tab;
    if (next !== undefined) {
      await ctx.scheduler.runAfter(0, internal.ingestion.refreshWriterFiles, {
        writerId: args.writerId,
        tab: next,
        cursor: page.isDone ? null : page.continueCursor,
      });
    }
    return { changed, done: next === undefined };
  },
});

/**
 * A person chose, on one file or for some initials, the writer the file
 * already has (2026-11-16; Greptile fix, 2026-11-17). When that writer's name
 * came from a PD, the name is now a person's (confirmDocumentName), so a
 * later PD that names someone else never takes it back. Nothing else
 * changes: no file's writer or stored name (the writer's label is the same),
 * no pick and no count. Admin only. True when the name became a person's.
 */
export const confirmWriterName = mutation({
  args: { writerId: v.id("pdWriters") },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const writer = await liveWriter(ctx, args.writerId);
    if (!writer) domainError("NOT_FOUND", "That writer is no longer in Banhall.");
    const after = await confirmDocumentName(ctx, writer, admin);
    return after.nameSource !== writer.nameSource;
  },
});

/** Past writers one read lists. */
const PAST_WRITERS_READ = 200;

/**
 * The writers the Import page's writer picker lists (2026-11-16): the team
 * members with a login (their own writer, if they have one yet, and the
 * past writer an Admin linked to them), then the writers with no login
 * (past writers), each with its label and whether its name came from a PD
 * (so choosing it on a file that has it can confirm that name,
 * confirmWriterName). Admin only (null otherwise).
 * Bounded: the roster's 200 people and 200 past writers (the index read
 * holds only writers with no account, so the cap counts them alone).
 */
export const writerChoices = query({
  args: {},
  returns: v.union(
    v.null(),
    v.object({
      members: v.array(
        v.object({
          userId: v.id("users"),
          label: v.string(),
          writerId: v.union(v.id("pdWriters"), v.null()),
          linkedWriterId: v.union(v.id("pdWriters"), v.null()),
        })
      ),
      pastWriters: v.array(
        v.object({
          writerId: v.id("pdWriters"),
          label: v.string(),
          initials: v.union(v.string(), v.null()),
          nameFromDocument: v.boolean(),
        })
      ),
    })
  ),
  handler: async (ctx) => {
    if ((await adminOrNull(ctx)) === null) return null;
    const roster = (await listTeamRoster(ctx)).filter(isLoginMember);
    const members = [];
    for (const user of roster) {
      const label = userDisplayLabel(user);
      if (label === "Unknown team member" || looksLikeEmail(label)) continue;
      const own = await writerOfUser(ctx, user._id);
      const linked = await linkedWriterOf(ctx, user._id);
      members.push({ userId: user._id, label, writerId: own?._id ?? null, linkedWriterId: linked?._id ?? null });
    }
    members.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
    const unlinked = await ctx.db
      .query("pdWriters")
      .withIndex("by_userId", (q) => q.eq("userId", undefined))
      .take(PAST_WRITERS_READ);
    const pastWriters = unlinked
      .map((writer) => ({
        writerId: writer._id,
        label: writerLabelFor(writer, null),
        initials: writer.initials ?? null,
        nameFromDocument: Boolean(writer.name) && writer.nameSource === "document",
      }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
    return { members, pastWriters };
  },
});

// ─── Moving to writers (2026-11-16, run once after the deploy) ──────────────
// Order: users.backfillUserInitials (saved initials from names), then
// ingestion.migrateImportWriterInitials (each "KT is Kim Tran" becomes a
// writer and a pick), which ends by scheduling
// ingestion.backfillImportWriters (every file on To review, Deleted and
// Approved gets its writer). Each is paged and safe to run again.

const WRITER_MIGRATION_BATCH = 50;

/**
 * Copies each importWriterInitials row (2026-11-12, "KT is Kim Tran" as text)
 * into the new model: a writer with that name, linked to a team member only
 * when exactly one member has that name and those saved initials (their own
 * writer), else the writer with no login that has that name (made with the
 * initials if there is none), and a pick for the initials, so the person's
 * statement still wins. Each row is marked as copied (migratedAt) in the
 * same transaction and never copied again, so running it again is safe and
 * never brings back a pick a person has undone. Paged; a pick already there
 * is kept. When done it schedules backfillImportWriters.
 */
export const migrateImportWriterInitials = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.object({ migrated: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("importWriterInitials")
      .paginate({ cursor: args.cursor ?? null, numItems: WRITER_MIGRATION_BATCH });
    let migrated = 0;
    for (const row of page.page) {
      // A row copied once is never copied again: a pick a person has undone
      // since stays undone. A row a pick already covers is marked too.
      if (row.migratedAt !== undefined) continue;
      await ctx.db.patch(row._id, { migratedAt: Date.now() });
      const initials = writerInitialsKey(row.initials);
      if (initials === null || (await writerPick(ctx, initials))) continue;
      const name = row.writerName.trim().replace(/\s+/g, " ");
      if (!name) continue;
      const setBy = ctx.db.normalizeId("users", row.setBy);
      if (!setBy) continue;
      const members = (await membersWithInitials(ctx, initials)).filter((user) => userDisplayLabel(user) === name);
      let writerId: Id<"pdWriters">;
      if (members.length === 1) {
        writerId = (await writerForUser(ctx, members[0]))._id;
      } else {
        const named = await ctx.db
          .query("pdWriters")
          .withIndex("by_name", (q) => q.eq("name", name))
          .take(10);
        const reuse = named.find((w) => !w.userId);
        writerId =
          reuse?._id ??
          (await ctx.db.insert("pdWriters", { initials, name, createdVia: "person", createdBy: setBy, createdAt: row.updatedAt, fileCount: 0, finalPdCount: 0 }));
      }
      await ctx.db.insert("pdWriterPicks", { initials, writerId, setBy, updatedAt: row.updatedAt });
      forgetWriterMatches(ctx);
      migrated += 1;
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.ingestion.migrateImportWriterInitials, { cursor: page.continueCursor });
    } else {
      await ctx.scheduler.runAfter(0, internal.ingestion.backfillImportWriters, { tab: "review", cursor: null });
    }
    return { migrated, done: page.isDone };
  },
});

/** The tabs the backfill walks: To review and Deleted are settled; Approved only gains a writer. */
const WRITER_BACKFILL_TABS = ["review", "deleted", "approved"] as const;
const writerBackfillTabValidator = v.union(v.literal("review"), v.literal("deleted"), v.literal("approved"));

/**
 * The writer a file whose writer a person typed as text (before writers
 * existed) points at: the team member who has exactly that name when there
 * is one, else the writer with no login by that name (made if there is none).
 */
async function writerForTypedName(
  ctx: MutationCtx,
  roster: Array<Doc<"users">>,
  name: string
): Promise<Doc<"pdWriters">> {
  const named = roster.filter((user) => isLoginMember(user) && userDisplayLabel(user) === name);
  return named.length === 1 ? await writerForUser(ctx, named[0]) : await writerForChoice(ctx, { kind: "name", name }, {});
}

/**
 * Gives every file its writer (2026-11-16), To review, then Deleted, then
 * Approved. On To review and Deleted a file is settled (the pick or the
 * check fills a file with no writer), and one whose writer a person set as
 * text gets the writer for that name (writerForTypedName). An approved file
 * gains only a writer reference, so the PD counts and Link include it: the
 * writer for its stored name whenever it has one (so it shows what it was
 * approved as, even when its initials stand for someone else now), else the
 * pick or the check for its initials. Its stored name is never rewritten (the sheet
 * shows the writer's label as it is now). Since 2026-11-17 it gives every
 * file its reviewer the same way (settled on To review and Deleted; an
 * approved file gains only the reference, from the pick or the check for
 * its reviewer initials). 100 files a run; it schedules the rest. Safe to
 * run again.
 */
/**
 * The reviewer initials of an approved file, for the writers backfill: the
 * stored ones, or, for a file approved before reviewers were read (its
 * stored initials empty), the ones its file name gives now. Read only: the
 * labels saved at approval stay as they were.
 */
function reviewerInitialsOfApproved(item: Doc<"ingestionItems">): string | null {
  if (takesInitialsReviewer(item)) return writerInitialsKey(item.reviewerInitials);
  if (item.reviewerInitials !== undefined || item.category === undefined) return null;
  const read = labelsForItemPath(item.path, item.name);
  return takesInitialsReviewer({ category: item.category, reviewerInitials: read.reviewerInitials })
    ? writerInitialsKey(read.reviewerInitials)
    : null;
}

export const backfillImportWriters = internalMutation({
  args: { tab: writerBackfillTabValidator, cursor: v.union(v.string(), v.null()) },
  returns: v.object({ changed: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("ingestionItems")
      .withIndex("by_sheetTab_and_companyKey", (q) => q.eq("sheetTab", args.tab))
      .paginate({ cursor: args.cursor, numItems: WRITER_MATCH_BATCH });
    let changed = 0;
    const groups = new Set<string>();
    const roster = await listTeamRoster(ctx);
    for (const item of page.page) {
      let patch: Partial<IngestionItemFields> = {};
      if (item.writerId === undefined && item.status === "approved" && item.writerName) {
        // Approved with a stored name (a person's, or one its initials stood
        // for then): the writer for that name, so it shows what it was
        // approved as, whatever its initials stand for now.
        patch = { writerId: (await writerForTypedName(ctx, roster, item.writerName))._id };
      } else if (item.writerId === undefined && writerSetByPerson(item) && item.writerName) {
        const writer = await writerForTypedName(ctx, roster, item.writerName);
        patch = { writerId: writer._id, writerName: await writerLabel(ctx, writer) };
      } else if (item.writerId === undefined && item.status === "approved" && takesInitialsWriter(item)) {
        const initials = writerInitialsKey(item.writerInitials)!;
        const writer = (await pickedWriter(ctx, initials)) ?? (await writerForInitials(ctx, initials));
        if (writer) patch = { writerId: writer.id };
      }
      // 2026-11-17 (edit after approval): never over a reviewer a person set.
      const approvedReviewerInitials =
        item.status === "approved" && !reviewerSetByPerson(item) ? reviewerInitialsOfApproved(item) : null;
      if (item.reviewerId === undefined && approvedReviewerInitials !== null) {
        // 2026-11-17: an approved file gains only a reviewer reference too,
        // the pick or the check for its reviewer initials. Files on To
        // review and Deleted get theirs when they are settled below.
        const initials = approvedReviewerInitials;
        const reviewer = (await pickedWriter(ctx, initials)) ?? (await writerForInitials(ctx, initials));
        // Only the reference, as for the writer: no source, since an
        // approved file follows neither a pick nor the check any more.
        if (reviewer) patch = { ...patch, reviewerId: reviewer.id };
      }
      if (item.status === "approved" && Object.keys(patch).length === 0) continue;
      const result = await patchItem(ctx, item, patch);
      if (!result.changed) continue;
      changed += 1;
      for (const key of pairGroupsTouched(item, result.after)) groups.add(key);
    }
    await recomputeGroups(ctx, groups, MANY_ROWS);
    const next = page.isDone ? WRITER_BACKFILL_TABS[WRITER_BACKFILL_TABS.indexOf(args.tab) + 1] : args.tab;
    if (next !== undefined) {
      await ctx.scheduler.runAfter(0, internal.ingestion.backfillImportWriters, {
        tab: next,
        cursor: page.isDone ? null : page.continueCursor,
      });
    } else {
      // Every file has its writer: now past writers can take names from PDs read before.
      await ctx.scheduler.runAfter(0, internal.ingestion.backfillDocumentWriterNames, {});
    }
    return { changed, done: next === undefined };
  },
});

// ─── Names from PDs read before (2026-11-16, run after the deploy) ──────────
// Files read before the names were kept have their text in storage but no
// documentWriterNames. backfillDocumentWriterNames reads that text for the
// final PDs, drafts and review copies on To review, Deleted and Approved, a
// page at a time, keeps the names on each file, and so lets a past writer
// the check made take its name from them (settleWithWriter). It runs after
// backfillImportWriters, and on its own. Safe to run again: a file that has
// its names already is skipped. A file that comes to need its names later
// (a person makes it a final PD, draft or review copy, or a reading that
// started before the deploy lands without them) is read on its own
// (readDocumentWriterNames, scheduled by insertItem and patchItem).

/** Rows one run of the names backfill pages through. */
const NAMES_BACKFILL_ROWS = 100;
/** Files whose full text one run reads, at most: each is up to 700 KB. */
const NAMES_BACKFILL_READS = 25;

/** Whether a file still needs its writer names read: it takes a writer from its initials, has read text and no names yet. */
function needsDocumentWriterNames(item: IngestionItemFields): boolean {
  return item.documentWriterNames === undefined && takesInitialsWriter(item) && hasReadText(item) && !isBeingRead(item.status);
}

/**
 * Schedules readDocumentWriterNames for a file a write left needing its
 * names (needsDocumentWriterNames) with full text in storage: one that just
 * came to take a writer (a person changed its category), or whose text just
 * landed without names (a reading begun before the deploy).
 */
async function scheduleNamesRead(ctx: MutationCtx, before: IngestionItemFields | null, after: Doc<"ingestionItems">) {
  if (after.textStorageId === undefined || !needsDocumentWriterNames(after)) return;
  if (before && needsDocumentWriterNames(before) && before.textStorageId === after.textStorageId) return;
  await ctx.scheduler.runAfter(0, internal.ingestion.readDocumentWriterNames, { itemId: after._id });
}

const namesBackfillItemValidator = v.object({
  itemId: v.id("ingestionItems"),
  textStorageId: v.union(v.id("_storage"), v.null()),
  // Only for a file with no full text in storage.
  preview: v.union(v.string(), v.null()),
});
const namesBackfillPageValidator = v.object({
  items: v.array(namesBackfillItemValidator),
  isDone: v.boolean(),
  continueCursor: v.string(),
});

async function namesBackfillItem(
  ctx: QueryCtx,
  item: Doc<"ingestionItems">
): Promise<Infer<typeof namesBackfillItemValidator>> {
  return {
    itemId: item._id,
    textStorageId: item.textStorageId ?? null,
    preview: item.textStorageId === undefined ? ((await readIngestionItemText(ctx, item)) ?? null) : null,
  };
}

/**
 * One page of 100 rows on `tab`, with the files among them the names
 * backfill reads (needsDocumentWriterNames).
 */
export const documentWriterNamesPage = internalQuery({
  args: { tab: writerBackfillTabValidator, cursor: v.union(v.string(), v.null()) },
  returns: namesBackfillPageValidator,
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("ingestionItems")
      .withIndex("by_sheetTab_and_companyKey", (q) => q.eq("sheetTab", args.tab))
      .paginate({ cursor: args.cursor, numItems: NAMES_BACKFILL_ROWS });
    const items = await Promise.all(
      page.page.filter(needsDocumentWriterNames).map((item) => namesBackfillItem(ctx, item))
    );
    return { items, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

/** One file, when it still needs its names read; null otherwise. */
export const documentWriterNamesItem = internalQuery({
  args: { itemId: v.id("ingestionItems") },
  returns: v.union(namesBackfillItemValidator, v.null()),
  handler: async (ctx, args) => {
    const item = await ctx.db.get(args.itemId);
    return item && needsDocumentWriterNames(item) ? await namesBackfillItem(ctx, item) : null;
  },
});

/**
 * Keeps the names read from each file's text (the names backfill's write),
 * which may name the file's past writer (settleWithWriter). A file that has
 * names already (a fresh read got there first), or whose text changed since
 * it was read, is left alone. Up to 25 files.
 */
export const recordDocumentWriterNames = internalMutation({
  args: {
    entries: v.array(
      v.object({
        itemId: v.id("ingestionItems"),
        textStorageId: v.union(v.id("_storage"), v.null()),
        names: v.array(v.string()),
      })
    ),
  },
  returns: v.object({ recorded: v.number() }),
  handler: async (ctx, args) => {
    let recorded = 0;
    const groups = new Set<string>();
    for (const entry of args.entries.slice(0, NAMES_BACKFILL_READS)) {
      const item = await ctx.db.get(entry.itemId);
      if (!item || item.documentWriterNames !== undefined || (item.textStorageId ?? null) !== entry.textStorageId) continue;
      const result = await patchItem(ctx, item, { documentWriterNames: cleanDocumentWriterNames(entry.names) });
      recorded += 1;
      for (const key of pairGroupsTouched(item, result.after)) groups.add(key);
    }
    await recomputeGroups(ctx, groups, MANY_ROWS);
    return { recorded };
  },
});

/**
 * The writer names in each file's text: its full text from storage, else its
 * preview (none when the stored text is gone or cannot be read).
 */
async function readNames(
  ctx: ActionCtx,
  items: ReadonlyArray<Infer<typeof namesBackfillItemValidator>>
): Promise<Array<{ itemId: Id<"ingestionItems">; textStorageId: Id<"_storage"> | null; names: string[] }>> {
  const entries = [];
  for (const item of items) {
    let names: string[] = [];
    try {
      const blob = item.textStorageId ? await ctx.storage.get(item.textStorageId) : null;
      names = writerNamesFromText(blob ? await blob.text() : (item.preview ?? ""));
    } catch (error) {
      // One unreadable text never stops the walk: the file keeps no names
      // (a person can still name its writer) and the rest go on.
      console.warn("Could not read a file's text for its writer names", {
        itemId: item.itemId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    entries.push({ itemId: item.itemId, textStorageId: item.textStorageId, names });
  }
  return entries;
}

/**
 * Reads the writer names in the text of files read before 2026-11-16 (see
 * above): To review, then Deleted, then Approved, 100 rows a run, reading
 * at most 25 files' text (a page with more is run again, without the files
 * just read), each run scheduling the next. Run it on its own with no
 * arguments. Returns how many files it kept names for in this run.
 */
export const backfillDocumentWriterNames = internalAction({
  args: { tab: v.optional(writerBackfillTabValidator), cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.object({ recorded: v.number(), done: v.boolean() }),
  handler: async (ctx, args): Promise<{ recorded: number; done: boolean }> => {
    const tab = args.tab ?? "review";
    const cursor = args.cursor ?? null;
    const page: Infer<typeof namesBackfillPageValidator> = await ctx.runQuery(internal.ingestion.documentWriterNamesPage, {
      tab,
      cursor,
    });
    const entries = await readNames(ctx, page.items.slice(0, NAMES_BACKFILL_READS));
    let recorded = 0;
    let saved = true;
    if (entries.length > 0) {
      try {
        recorded = (await ctx.runMutation(internal.ingestion.recordDocumentWriterNames, { entries })).recorded;
      } catch (error) {
        // Keep walking: these files stay without names until a later run.
        saved = false;
        console.warn("Could not keep the writer names of a page of files", {
          tab,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // More files on this page than one run reads: the same page again (the
    // files just read have names now, so they are left out). Else, or when
    // keeping them failed, the next page, then the next tab.
    const again = page.items.length > NAMES_BACKFILL_READS && saved;
    const next = again || !page.isDone ? tab : WRITER_BACKFILL_TABS[WRITER_BACKFILL_TABS.indexOf(tab) + 1];
    if (next !== undefined) {
      await ctx.scheduler.runAfter(0, internal.ingestion.backfillDocumentWriterNames, {
        tab: next,
        cursor: again ? cursor : page.isDone ? null : page.continueCursor,
      });
    }
    return { recorded, done: next === undefined };
  },
});

/**
 * Reads the writer names of one file that came to need them after the
 * backfill (scheduleNamesRead), and keeps them. Nothing when it no longer
 * needs them.
 */
export const readDocumentWriterNames = internalAction({
  args: { itemId: v.id("ingestionItems") },
  returns: v.object({ recorded: v.number() }),
  handler: async (ctx, args): Promise<{ recorded: number }> => {
    const item: Infer<typeof namesBackfillItemValidator> | null = await ctx.runQuery(
      internal.ingestion.documentWriterNamesItem,
      { itemId: args.itemId }
    );
    if (item === null) return { recorded: 0 };
    const entries = await readNames(ctx, [item]);
    try {
      return await ctx.runMutation(internal.ingestion.recordDocumentWriterNames, { entries });
    } catch (error) {
      console.warn("Could not keep a file's writer names", {
        itemId: args.itemId,
        error: error instanceof Error ? error.message : String(error),
      });
    return { recorded: 0 };
    }
  },
});

/** True when a PD file with extracted text has not yet had CRA Section C client contacts parsed. */
function needsDocumentClientNames(item: Doc<"ingestionItems">): boolean {
  return (
    item.documentClientNames === undefined &&
    hasReadText(item) &&
    (item.category === "final_pd" || item.category === "draft" || item.category === "review_copy")
  );
}

/** One page of 100 rows on `tab` whose PD text has not yet been parsed for Section C contacts. */
export const documentClientNamesPage = internalQuery({
  args: { tab: writerBackfillTabValidator, cursor: v.union(v.string(), v.null()) },
  returns: namesBackfillPageValidator,
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("ingestionItems")
      .withIndex("by_sheetTab_and_companyKey", (q) => q.eq("sheetTab", args.tab))
      .paginate({ cursor: args.cursor, numItems: NAMES_BACKFILL_ROWS });
    const items = await Promise.all(
      page.page.filter(needsDocumentClientNames).map((item) => namesBackfillItem(ctx, item))
    );
    return { items, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

/** Stores Section C client contacts for up to 25 backfilled rows (skips rows already populated or whose text changed). */
export const recordDocumentClientNames = internalMutation({
  args: {
    entries: v.array(
      v.object({
        itemId: v.id("ingestionItems"),
        textStorageId: v.union(v.id("_storage"), v.null()),
        contacts: v.array(documentClientNameValidator),
      })
    ),
  },
  returns: v.object({ recorded: v.number() }),
  handler: async (ctx, args) => {
    let recorded = 0;
    for (const entry of args.entries.slice(0, NAMES_BACKFILL_READS)) {
      const item = await ctx.db.get(entry.itemId);
      if (!item || item.documentClientNames !== undefined || (item.textStorageId ?? null) !== entry.textStorageId) {
        continue;
      }
      await ctx.db.patch(item._id, {
        documentClientNames: cleanDocumentClientNames(entry.contacts),
      });
      recorded += 1;
    }
    return { recorded };
  },
});

async function readClientNames(
  ctx: ActionCtx,
  items: ReadonlyArray<Infer<typeof namesBackfillItemValidator>>
): Promise<Array<{ itemId: Id<"ingestionItems">; textStorageId: Id<"_storage"> | null; contacts: DocumentClientName[] }>> {
  const entries = [];
  for (const item of items) {
    try {
      const blob = item.textStorageId ? await ctx.storage.get(item.textStorageId) : null;
      const contacts = clientNamesFromSectionC(blob ? await blob.text() : (item.preview ?? ""));
      entries.push({ itemId: item.itemId, textStorageId: item.textStorageId, contacts });
    } catch (error) {
      console.warn("Could not read a file's text for Section C contacts", {
        itemId: item.itemId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return entries;
}

/**
 * Zero-LLM backfill of CRA Schedule 60 Section C client contact names across
 * previously extracted PD rows (review, deleted, approved), 100 rows per run,
 * reading at most 25 stored text blobs per run and scheduling the next page.
 */
export const backfillDocumentClientNames = internalAction({
  args: {
    tab: v.optional(writerBackfillTabValidator),
    cursor: v.optional(v.union(v.string(), v.null())),
    skip: v.optional(v.number()),
  },
  returns: v.object({ recorded: v.number(), done: v.boolean() }),
  handler: async (ctx, args): Promise<{ recorded: number; done: boolean }> => {
    const tab = args.tab ?? "review";
    const cursor = args.cursor ?? null;
    const skip = Math.max(0, Math.floor(args.skip ?? 0));
    const page: Infer<typeof namesBackfillPageValidator> = await ctx.runQuery(
      internal.ingestion.documentClientNamesPage,
      { tab, cursor }
    );
    const batch = page.items.slice(skip, skip + NAMES_BACKFILL_READS);
    const entries = await readClientNames(ctx, batch);
    let recorded = 0;
    let saved = true;
    if (entries.length > 0) {
      try {
        recorded = (await ctx.runMutation(internal.ingestion.recordDocumentClientNames, { entries })).recorded;
      } catch (error) {
        saved = false;
        console.warn("Could not store Section C contacts for a page of files", {
          tab,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const again = batch.length > 0 && skip + batch.length < page.items.length;
    const nextSkip = saved ? skip + (batch.length - entries.length) : skip + batch.length;
    const next = again || !page.isDone ? tab : WRITER_BACKFILL_TABS[WRITER_BACKFILL_TABS.indexOf(tab) + 1];
    if (next !== undefined) {
      await ctx.scheduler.runAfter(0, internal.ingestion.backfillDocumentClientNames, {
        tab: next,
        cursor: again ? cursor : page.isDone ? null : page.continueCursor,
        ...(again && nextSkip > 0 ? { skip: nextSkip } : {}),
      });
    }
    return { recorded, done: next === undefined };
  },
});

// ─── A new company's industry (2026-11-12) ──────────────────────────────────

/** The longest industry slug kept. */
const MAX_INDUSTRY = 60;

/**
 * Picks the industry of a company on the sheet that the app does not have
 * yet (no company, merged company or projects with its key), kept by company
 * key so it holds on every tab and can be used when the company is created
 * on approval. `industry` is from the app's industry list (stored as its
 * slug, as clients.industry is); admins may add one, as on New company.
 * Admin only.
 */
export const setNewCompanyIndustry = mutation({
  args: { companyKey: v.string(), industry: v.string() },
  returns: v.object({ industry: v.string() }),
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const companyKey = args.companyKey.trim();
    if (companyKey === NO_COMPANY_KEY || dashboardCompanyKey(companyKey) !== companyKey) {
      domainError("INVALID_INPUT", "Pick the company first.");
    }
    const industry = industrySlug(args.industry);
    if (!industry) domainError("INVALID_INPUT", "Pick an industry.");
    if (industry.length > MAX_INDUSTRY) domainError("INVALID_INPUT", `An industry can be up to ${MAX_INDUSTRY} characters.`);
    if ((await knownCompany(ctx, companyKey)) !== null) {
      domainError("INVALID_INPUT", "This company is already in Banhall. Change its industry on its company page.");
    }
    const picks = await newCompanyPicks(ctx, companyKey);
    if (!picks) {
      await ctx.db.insert("importNewCompanies", { companyKey, industry, setBy: admin, updatedAt: Date.now() });
    } else if (picks.industry !== industry) {
      await ctx.db.patch(picks._id, { industry, setBy: admin, updatedAt: Date.now() });
    }
    return { industry };
  },
});

/**
 * Marks a new company band as intentionally distinct from similar existing
 * Banhall clients (or clears that mark) so the "Similar to [Client]?" prompt
 * stays dismissed. Never auto-merges. Admin only.
 */
export const confirmNewCompanyDistinct = mutation({
  args: { companyKey: v.string(), distinct: v.boolean() },
  returns: v.object({ confirmedDistinct: v.boolean() }),
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const companyKey = args.companyKey.trim();
    if (companyKey === NO_COMPANY_KEY || dashboardCompanyKey(companyKey) !== companyKey) {
      domainError("INVALID_INPUT", "Pick the company first.");
    }
    if ((await knownCompany(ctx, companyKey)) !== null) {
      domainError("INVALID_INPUT", "This company is already in Banhall.");
    }
    const picks = await newCompanyPicks(ctx, companyKey);
    const value = args.distinct ? true : undefined;
    if (!picks) {
      if (args.distinct) {
        await ctx.db.insert("importNewCompanies", {
          companyKey,
          confirmedDistinct: true,
          setBy: admin,
          updatedAt: Date.now(),
        });
      }
    } else if (picks.confirmedDistinct !== value) {
      await ctx.db.patch(picks._id, {
        confirmedDistinct: value,
        setBy: admin,
        updatedAt: Date.now(),
      });
    }
    return { confirmedDistinct: args.distinct };
  },
});

async function moveBandBatchToClient(
  ctx: MutationCtx,
  fromCompanyKey: string,
  targetName: string
): Promise<{ moved: number; hasMore: boolean }> {
  const rows = await ctx.db
    .query("ingestionItems")
    .withIndex("by_sheetTab_and_companyKey", (q) =>
      q.eq("sheetTab", "review").eq("companyKey", fromCompanyKey)
    )
    .take(SHEET_BATCH_MAX_FILES + 1);
  const batch = rows.slice(0, SHEET_BATCH_MAX_FILES);
  const hasMore = rows.length > SHEET_BATCH_MAX_FILES;
  const groups = new Set<string>();
  let moved = 0;
  for (const item of batch) {
    const result = await patchItem(
      ctx,
      item,
      {
        clientName: targetName,
        editedLabels: mergeEditedLabels(item.editedLabels, ["company"]),
      },
      { touch: true }
    );
    if (result.changed) {
      moved += 1;
      for (const key of pairGroupsTouched(item, result.after)) groups.add(key);
    }
  }
  if (groups.size > 0) await recomputeGroups(ctx, groups, MANY_ROWS);
  return { moved, hasMore };
}

/**
 * Moves all staged ("To review") files from a new company band onto an
 * existing active Banhall client when an Admin confirms a "Similar to [Name]?"
 * match. Moves the first 100 files synchronously and schedules continuation
 * batches if more remain. Admin only.
 */
export const snapBandToCompany = mutation({
  args: {
    fromCompanyKey: v.string(),
    targetClientId: v.id("clients"),
  },
  returns: v.object({
    moved: v.number(),
    hasMore: v.boolean(),
    targetName: v.string(),
  }),
  handler: async (ctx, args) => {
    await assertAdmin(ctx);
    const fromCompanyKey = args.fromCompanyKey.trim();
    if (fromCompanyKey === NO_COMPANY_KEY || dashboardCompanyKey(fromCompanyKey) !== fromCompanyKey) {
      domainError("INVALID_INPUT", "Pick a company band to move.");
    }
    const target = await ctx.db.get(args.targetClientId);
    if (!target || target.status !== "active") {
      domainError("NOT_FOUND", "That company is no longer active in Banhall.");
    }
    if (target.nameKey === fromCompanyKey) {
      domainError("INVALID_INPUT", "Those files are already under that company.");
    }
    const { moved, hasMore } = await moveBandBatchToClient(ctx, fromCompanyKey, target.name);
    if (hasMore) {
      await ctx.scheduler.runAfter(0, internal.ingestion.continueSnapBandToCompany, {
        fromCompanyKey,
        targetName: target.name,
      });
    }
    return { moved, hasMore, targetName: target.name };
  },
});

export const continueSnapBandToCompany = internalMutation({
  args: {
    fromCompanyKey: v.string(),
    targetName: v.string(),
  },
  returns: v.object({ moved: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const { moved, hasMore } = await moveBandBatchToClient(ctx, args.fromCompanyKey, args.targetName);
    if (hasMore) {
      await ctx.scheduler.runAfter(0, internal.ingestion.continueSnapBandToCompany, {
        fromCompanyKey: args.fromCompanyKey,
        targetName: args.targetName,
      });
    }
    return { moved, done: !hasMore };
  },
});

// ─── Sync trigger ───────────────────────────────────────────────────────────

export const startSync = mutation({
  args: {},
  handler: async (ctx) => {
    const admin = await assertAdmin(ctx);
    if (graphConfiguration().state !== "configured") {
      throw new Error(
        "Microsoft Graph is not configured — set MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET, MS_DRIVE_ID"
      );
    }
    const latest = await ctx.db
      .query("oneDriveSyncRuns")
      .withIndex("by_startedAt")
      .order("desc")
      .first();
    // Heartbeat-based staleness: a healthy continuation chain keeps patching
    // lastProgressAt, so long backlogs don't trip this; a crashed action goes
    // quiet and frees the lock after 15 minutes.
    const lastBeat = latest?.lastProgressAt ?? latest?.startedAt ?? 0;
    if (latest?.status === "running" && Date.now() - lastBeat < 15 * 60 * 1000) {
      throw new Error("A sync is already running");
    }
    // 2026-11-12: the run's files arrive in one Import batch (History tab).
    const now = Date.now();
    const batchId = await ctx.db.insert("importBatches", {
      source: "onedrive",
      addedBy: admin as Id<"users">,
      startedAt: now,
      lastFileAt: now,
      added: 0,
      alreadyHere: 0,
      failed: 0,
      read: 0,
      couldNotRead: 0,
    });
    const runId = await ctx.db.insert("oneDriveSyncRuns", {
      status: "running",
      triggeredBy: admin,
      startedAt: now,
      lastProgressAt: now,
      discovered: 0,
      processed: 0,
      skipped: 0,
      batchId,
    });
    await ctx.scheduler.runAfter(0, internal.ingestionSync.syncOneDrive, {
      runId,
    });
    return runId;
  },
});

// ─── Internal plumbing used by convex/ingestionSync.ts and http.ts ──────────

export const getSyncState = internalQuery({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("oneDriveSyncState")
      .withIndex("by_key", (q) => q.eq("key", SYNC_STATE_KEY))
      .unique();
  },
});

async function patchSyncState(
  ctx: MutationCtx,
  patch: { deltaLink?: string | undefined; nextLink?: string | undefined }
) {
  const existing = await ctx.db
    .query("oneDriveSyncState")
    .withIndex("by_key", (q) => q.eq("key", SYNC_STATE_KEY))
    .unique();
  if (existing) {
    await ctx.db.patch(existing._id, { ...patch, updatedAt: Date.now() });
  } else {
    await ctx.db.insert("oneDriveSyncState", {
      key: SYNC_STATE_KEY,
      ...patch,
      updatedAt: Date.now(),
    });
  }
}

/** Walk complete: store the deltaLink, clear any mid-walk checkpoint. */
export const saveDeltaLink = internalMutation({
  args: { deltaLink: v.string() },
  handler: async (ctx, args) => {
    await patchSyncState(ctx, { deltaLink: args.deltaLink, nextLink: undefined });
    return null;
  },
});

/** Mid-walk checkpoint so a large discovery resumes instead of replaying. */
export const saveNextLink = internalMutation({
  args: { nextLink: v.string() },
  handler: async (ctx, args) => {
    await patchSyncState(ctx, { nextLink: args.nextLink });
    return null;
  },
});

/** Graph 410 resyncRequired: drop cursors and re-walk from scratch. */
export const clearSyncCursor = internalMutation({
  args: {},
  handler: async (ctx) => {
    await patchSyncState(ctx, { deltaLink: undefined, nextLink: undefined });
    return null;
  },
});

const upsertFields = {
  driveItemId: v.string(),
  path: v.string(),
  name: v.string(),
  clientName: v.optional(v.string()),
  fiscalYearLabel: v.optional(v.string()),
  fiscalYear: v.optional(v.number()),
  docKind: v.union(
    v.literal("pd"),
    v.literal("transcript"),
    v.literal("supporting"),
    v.literal("unknown")
  ),
  size: v.number(),
  lastModifiedAt: v.number(),
  contentHash: v.string(),
  pairGroupKey: v.string(),
};

type UpsertArgs = {
  driveItemId: string;
  path: string;
  name: string;
  clientName?: string;
  fiscalYearLabel?: string;
  fiscalYear?: number;
  docKind: "pd" | "transcript" | "supporting" | "unknown";
  size: number;
  lastModifiedAt: number;
  contentHash: string;
  pairGroupKey: string;
};

/**
 * A science code read from the document belongs to the bytes it was read
 * from: clear it when the file goes back to be read again. A person's code stays.
 */
function documentCodeCleared(item: Doc<"ingestionItems">): Partial<IngestionItemFields> {
  return item.scienceCodeSource === "document"
    ? { scienceCode: undefined, scienceCodeSource: undefined }
    : {};
}

// ─── Batches of arriving files (2026-11-12, the Import page) ────────────────
// Every file that arrives (new, or new bytes) is New for 24 hours and points
// at the batch it came in: a drop or Add files on the Import page, a run of
// the client uploader, or a OneDrive sync run. The batch counts what arrived,
// what was already here, what the browser could not send and how much has
// been read, for the History tab and the status line under the toolbar.

/** Files the uploader sends with no longer gap than this between them are one batch. */
const UPLOADER_BATCH_GAP_MS = 10 * 60_000;
/** How long a file stays New. */
const NEW_FOR_MS = 24 * 60 * 60_000;
/** New flags one clearExpiredNew run clears before it schedules the next. */
const NEW_CLEAR_BATCH = 100;

/**
 * Where a file arrived from, for upsertDiscovered. `storageId` (2026-12-10):
 * its bytes are already stored, so a row that needs reading is written as
 * "fetched" with them in the same write and its read is scheduled
 * `readDelayMs` from now. `category` and `companyName`: the category and
 * company the page knows, which win over the path (and over a company a
 * scheme-named file's own name gives) unless a person already set that
 * label on the row.
 */
type Arrival = {
  batchId?: Id<"importBatches">;
  now: number;
  resumeMissingBytes?: boolean;
  storageId?: Id<"_storage">;
  readDelayMs?: number;
  category?: IngestionCategory;
  companyName?: string;
};

/**
 * The labels a row keeps through pathFieldsFor, with the page's category and
 * company added as labels a person set (the admin picked them), each unless
 * a person already set that label on the row.
 */
function keptWithContext(
  existing: Doc<"ingestionItems"> | null,
  arrival: Pick<Arrival, "category" | "companyName">
): Pick<IngestionItemFields, "editedLabels" | "category" | "clientName"> | Doc<"ingestionItems"> | null {
  const edited = existing?.editedLabels ?? [];
  const added: EditableLabel[] = [];
  const set: Pick<Partial<IngestionItemFields>, "category" | "clientName"> = {};
  if (arrival.category && !edited.includes("category")) {
    set.category = arrival.category;
    added.push("category");
  }
  if (arrival.companyName && !edited.includes("company")) {
    set.clientName = arrival.companyName;
    added.push("company");
  }
  if (added.length === 0) return existing;
  return { ...(existing ?? {}), ...set, editedLabels: mergeEditedLabels(existing?.editedLabels, added) };
}

/** The editedLabels a write stores when the page's category or company was applied. */
function contextLabels(
  kept: Pick<IngestionItemFields, "editedLabels"> | null,
  arrival: Pick<Arrival, "category" | "companyName">
): Partial<IngestionItemFields> {
  return (arrival.category || arrival.companyName) && kept?.editedLabels ? { editedLabels: kept.editedLabels } : {};
}

/**
 * The stored original and text of a row whose bytes were replaced, deleted
 * once no row holds them (2026-12-10). Called after the patch that let go of
 * them, in the same mutation. Bytes another row reuses (a file with the
 * same bytes elsewhere) stay.
 */
async function releaseReplacedBlobs(ctx: MutationCtx, before: Doc<"ingestionItems">, after: Doc<"ingestionItems">) {
  for (const id of [before.storageId, before.textStorageId]) {
    if (!id || id === after.storageId || id === after.textStorageId) continue;
    // Already gone (deleted by hand, or never stored): nothing to release.
    if (await ctx.db.system.get("_storage", id)) await deleteStorageIfUnreferenced(ctx, id);
  }
}

/**
 * Hands a "fetched" file to reading and keeps the scheduled job on the row,
 * so the stuck-read sweep can tell a read that ended without a result.
 */
async function scheduleRead(ctx: MutationCtx, itemId: Id<"ingestionItems">, delayMs: number) {
  const jobId = await ctx.scheduler.runAfter(Math.max(0, delayMs), internal.ingestionSync.extractUploadedItem, {
    itemId,
  });
  await ctx.db.patch(itemId, { readJobId: jobId });
}

/** The fields of a row that needs reading: "fetched" with its stored bytes, or "discovered" to fetch them. */
function toReadFields(
  arrival: Arrival
): { status: "fetched" | "discovered" } & Pick<Partial<IngestionItemFields>, "storageId" | "readRetriedAt"> {
  return arrival.storageId
    ? { status: "fetched", storageId: arrival.storageId, readRetriedAt: undefined }
    : { status: "discovered" };
}

type BatchChange = Partial<Record<"added" | "alreadyHere" | "read" | "couldNotRead", number>>;

/**
 * Rows a batch's read counts are spread over (importBatchReadCounts), so
 * reads that finish at once rarely write the same row (2026-12-10, Import
 * fix round 1: one batch of 15,000 files had every read write its batch row).
 */
const READ_COUNT_SHARDS = 16;

/**
 * Adds finished reads to one of a batch's read-count rows, picked at random.
 * The batch row itself is neither read nor written, so a read never
 * conflicts with files still arriving in the batch.
 */
async function addBatchReads(
  ctx: MutationCtx,
  batchId: Id<"importBatches">,
  read: number,
  couldNotRead: number,
  now: number
) {
  if (read <= 0 && couldNotRead <= 0) return;
  const shard = Math.floor(Math.random() * READ_COUNT_SHARDS);
  const row = await ctx.db
    .query("importBatchReadCounts")
    .withIndex("by_batchId_and_shard", (q) => q.eq("batchId", batchId).eq("shard", shard))
    .first();
  if (row) {
    await ctx.db.patch(row._id, {
      read: row.read + Math.max(0, read),
      couldNotRead: row.couldNotRead + Math.max(0, couldNotRead),
      lastReadAt: Math.max(row.lastReadAt, now),
    });
  } else {
    await ctx.db.insert("importBatchReadCounts", {
      batchId,
      shard,
      read: Math.max(0, read),
      couldNotRead: Math.max(0, couldNotRead),
      lastReadAt: now,
    });
  }
}

/**
 * A batch's read counts: those on its own row (batches from before the
 * read-count rows) plus its read-count rows'.
 */
async function batchReadTotals(
  ctx: QueryCtx,
  batch: Doc<"importBatches">
): Promise<{ read: number; couldNotRead: number; lastReadAt: number | undefined }> {
  const shards = await ctx.db
    .query("importBatchReadCounts")
    .withIndex("by_batchId_and_shard", (q) => q.eq("batchId", batch._id))
    .take(READ_COUNT_SHARDS * 2);
  let { read, couldNotRead, lastReadAt } = batch;
  for (const shard of shards) {
    read += shard.read;
    couldNotRead += shard.couldNotRead;
    lastReadAt = Math.max(lastReadAt ?? 0, shard.lastReadAt);
  }
  return { read, couldNotRead, lastReadAt };
}

/**
 * Moves a batch's counters (missing batch: nothing). `arrived` moves
 * lastFileAt too. Finished reads go to its read-count rows (addBatchReads).
 */
async function changeBatch(
  ctx: MutationCtx,
  batchId: Id<"importBatches"> | undefined,
  change: BatchChange,
  now: number,
  arrived: boolean
) {
  if (!batchId) return;
  await addBatchReads(ctx, batchId, change.read ?? 0, change.couldNotRead ?? 0, now);
  const by = { added: change.added ?? 0, alreadyHere: change.alreadyHere ?? 0 };
  if (by.added === 0 && by.alreadyHere === 0 && !arrived) return;
  const batch = await ctx.db.get(batchId);
  if (!batch) return;
  const patch: Partial<Doc<"importBatches">> = {};
  for (const key of ["added", "alreadyHere"] as const) {
    if (by[key] !== 0) patch[key] = Math.max(0, batch[key] + by[key]);
  }
  if (arrived) patch.lastFileAt = Math.max(batch.lastFileAt, now);
  if (Object.keys(patch).length > 0) await ctx.db.patch(batchId, patch);
}

/**
 * The fields of a file that just arrived: New from now, in its batch, which
 * waits for its reading. A file that was still waiting stops waiting for its
 * earlier copy (that copy's batch counts it as done), so no batch waits on a
 * copy that was replaced. Since 2026-11-19 this holds in the same batch too:
 * both arrivals count in `added`, so each needs its own done.
 */
async function arrivalFields(
  ctx: MutationCtx,
  existing: Doc<"ingestionItems"> | null,
  arrival: Arrival
): Promise<Partial<IngestionItemFields>> {
  if (existing?.batchReadPending && existing.batchId) {
    await changeBatch(ctx, existing.batchId, { read: 1 }, arrival.now, false);
  }
  return {
    isNew: true,
    arrivedAt: arrival.now,
    batchId: arrival.batchId,
    batchReadPending: arrival.batchId ? true : undefined,
  };
}

/**
 * A file left "being read" (read, could not be read, gone, or rejected or
 * deleted before it was read): the batch it arrived in counts it as done,
 * once. A file that will never be read counts as done rather than leaving
 * the batch's added count, so History still says how many were added.
 * Returns the fields that say it no longer waits.
 */
async function finishBatchRead(
  ctx: MutationCtx,
  item: Doc<"ingestionItems">,
  couldNotRead: boolean
): Promise<Partial<IngestionItemFields>> {
  if (!item.batchReadPending) return {};
  await changeBatch(ctx, item.batchId, { read: 1, couldNotRead: couldNotRead ? 1 : 0 }, Date.now(), false);
  return { batchReadPending: undefined };
}

/**
 * Stage or refresh one drive item. The feeders send classify's view of the
 * path; the stored client, fiscal year, docKind, pairing key and labels are
 * worked out here from the path (pathFieldsFor, then settleItem), keeping
 * any label a person set. Adds the pair groups the write touched to `groups`.
 * A file that arrives (a new row, new bytes, or a failed file sent again) is
 * New and joins `arrival`'s batch (2026-11-12); a rename or move is not.
 */
async function upsertDiscovered(
  ctx: MutationCtx,
  args: UpsertArgs,
  groups: Set<string>,
  arrival: Arrival = { now: Date.now() }
): Promise<Id<"ingestionItems"> | null> {
  const existing = await ctx.db
    .query("ingestionItems")
    .withIndex("by_driveItemId", (q) => q.eq("driveItemId", args.driveItemId))
    .unique();
  const kept = existing?.status === "approved" ? existing : keptWithContext(existing, arrival);
  const fromPath = pathFieldsFor(args.path, args.name, kept);
  const labels = existing?.status === "approved" ? {} : contextLabels(kept, arrival);
  if (!existing) {
    // One write: a file whose bytes are stored is "fetched" from the start.
    const id = await insertItem(ctx, {
      ...args,
      ...fromPath,
      ...labels,
      ...(await arrivalFields(ctx, null, arrival)),
      ...toReadFields(arrival),
      updatedAt: Date.now(),
    });
    if (arrival.storageId) await scheduleRead(ctx, id, arrival.readDelayMs ?? 0);
    return id;
  }
  const noteGroups = (after: Doc<"ingestionItems">) => {
    for (const key of pairGroupsTouched(existing, after)) groups.add(key);
  };
  if (existing.contentHash === args.contentHash) {
    // Failed items with unchanged bytes still deserve a retry; a transient
    // download/extract error must not be permanent. An interrupted HTTP upload
    // can also leave a "discovered" row with no stored bytes yet, so retrying
    // from the uploader must attach bytes instead of skipping as unchanged.
    if (
      existing.status === "failed" ||
      (arrival.resumeMissingBytes === true && existing.status === "discovered" && !existing.storageId)
    ) {
      const { after } = await patchItem(ctx, existing, {
        ...args,
        ...fromPath,
        ...labels,
        ...documentCodeCleared(existing),
        ...(await arrivalFields(ctx, existing, arrival)),
        ...toReadFields(arrival),
        error: undefined,
        updatedAt: Date.now(),
      });
      noteGroups(after);
      if (arrival.storageId) {
        await releaseReplacedBlobs(ctx, existing, after);
        await scheduleRead(ctx, existing._id, arrival.readDelayMs ?? 0);
      }
      return existing._id;
    }
    if (existing.status === "approved") {
      // An approved file keeps what it was approved as: the Brain (and a
      // project it was ported to) hold that client, year and kind. Patch only
      // what main patched; no label, client, year, docKind, category, pairing
      // key or count moves. (settleItem still fills the labels of a row
      // approved before they existed, from its approved client and year.)
      const { after } = await patchItem(ctx, existing, {
        path: args.path,
        name: args.name,
        lastModifiedAt: args.lastModifiedAt,
        // The file is back to the bytes it was approved as: drop the
        // "changed after approval" flag and the changed bytes kept for it.
        ...(existing.changedAfterApprovalHash !== undefined
          ? { extractNote: undefined, changedAfterApprovalSize: undefined, changedAfterApprovalHash: undefined }
          : {}),
        updatedAt: Date.now(),
      });
      noteGroups(after);
      return null;
    }
    // Metadata-only change (rename or move) of a file on the review tab, or
    // a rejected or deleted one (so it is right if it is restored): keep the
    // review state (status, notes, reviewer). The client, fiscal year,
    // docKind and pairing key follow the new path like the labels do, so
    // approval and pairing see the company the sheet shows; both pair groups
    // are recomputed.
    const movePatch: Partial<IngestionItemFields> = {
      path: args.path,
      name: args.name,
      ...fromPath,
      ...labels,
      lastModifiedAt: args.lastModifiedAt,
      updatedAt: Date.now(),
    };
    if (movePatch.category === "final_pd" && existing.category !== "final_pd") {
      // Extraction kept a science code only for a file that was a final PD
      // then, and unchanged bytes are not read again: read it from the
      // stored preview, as a person's change of category does.
      const { _id, _creationTime, ...stored } = existing;
      Object.assign(movePatch, await previewScienceCodeForItem(ctx, existing._id, settleItem({ ...stored, ...movePatch })));
    }
    const { after } = await patchItem(ctx, existing, movePatch);
    noteGroups(after);
    return null;
  }
  if (existing.status === "approved") {
    // Never silently reset an approved item: its brainSources row would go
    // stale with no revocation. Flag it for the admin instead.
    // The changed bytes' size and hash are kept, so a check for them says
    // "here" and the uploader stops sending them on every run.
    const { after } = await patchItem(ctx, existing, {
      extractNote:
        "Content changed in OneDrive after approval - re-review; the Brain still holds the earlier version",
      lastModifiedAt: args.lastModifiedAt,
      changedAfterApprovalSize: args.size,
      changedAfterApprovalHash: args.contentHash,
      updatedAt: Date.now(),
    });
    noteGroups(after);
    return null;
  }
  // Content changed on the drive; back to the start of the pipeline.
  await deleteIngestionItemText(ctx, existing._id);
  const { after } = await patchItem(ctx, existing, {
    ...args,
    ...fromPath,
    ...labels,
    ...documentCodeCleared(existing),
    ...(await arrivalFields(ctx, existing, arrival)),
    storageId: undefined,
    ...toReadFields(arrival),
    text: undefined,
    textLength: undefined,
    textStorageId: undefined,
    documentWriterNames: undefined,
    documentClientNames: undefined,
    extractNote: undefined,
    error: undefined,
    deletedFromStatus: undefined,
    deletedBy: undefined,
    deletedAt: undefined,
    changedAfterApprovalSize: undefined,
    changedAfterApprovalHash: undefined,
    updatedAt: Date.now(),
  });
  noteGroups(after);
  // The earlier bytes and their text are no longer this file's (2026-12-10).
  await releaseReplacedBlobs(ctx, existing, after);
  if (arrival.storageId) await scheduleRead(ctx, existing._id, arrival.readDelayMs ?? 0);
  return existing._id;
}

/** Named uploader runs looked past for an open unnamed batch. */
const UPLOADER_OPEN_BATCHES_READ = 50;

/**
 * The open batch of the client uploader, or a new one: the uploader sends
 * no person and no batch (scripts/client-uploader is unchanged), so files
 * that arrive within UPLOADER_BATCH_GAP_MS of the last one are one batch.
 */
async function uploaderBatch(ctx: MutationCtx, now: number): Promise<Id<"importBatches">> {
  // Only a batch with no run id is an open quiet-gap batch: a run that names
  // itself (batchKey) never takes in an unnamed upload, and never cuts off
  // an unnamed run that is still sending. Looked at newest first, within
  // the gap only.
  const recent = ctx.db
    .query("importBatches")
    .withIndex("by_source_and_lastFileAt", (q) =>
      q.eq("source", "uploader").gte("lastFileAt", now - UPLOADER_BATCH_GAP_MS)
    )
    .order("desc");
  let last: Doc<"importBatches"> | null = null;
  let looked = 0;
  for await (const batch of recent) {
    if (batch.batchKey === undefined) {
      last = batch;
      break;
    }
    if (++looked >= UPLOADER_OPEN_BATCHES_READ) break;
  }
  if (last) return last._id;
  return await ctx.db.insert("importBatches", {
    source: "uploader",
    startedAt: now,
    lastFileAt: now,
    added: 0,
    alreadyHere: 0,
    failed: 0,
    read: 0,
    couldNotRead: 0,
  });
}

/**
 * Upsert a discovered drive item. Returns the item id when it needs
 * fetching/extraction, or null when the stored copy is already current or the
 * item was already reviewed. `via: "uploader"` (the upload route): the file
 * joins the uploader's open batch, which counts it as added or already here.
 */
export const upsertDiscoveredItem = internalMutation({
  args: {
    ...upsertFields,
    via: v.optional(v.literal("uploader")),
    resumeMissingBytes: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<Id<"ingestionItems"> | null> => {
    const { via, resumeMissingBytes, ...fields } = args;
    const groups = new Set<string>();
    const now = Date.now();
    const batchId = via === "uploader" ? await uploaderBatch(ctx, now) : undefined;
    const id = await upsertDiscovered(ctx, fields, groups, {
      batchId,
      now,
      resumeMissingBytes: Boolean(resumeMissingBytes),
    });
    await changeBatch(ctx, batchId, id === null ? { alreadyHere: 1 } : { added: 1 }, now, true);
    await recomputeGroups(ctx, groups, ONE_ROW);
    return id;
  },
});

/** Page-sized batch upsert for the delta walk (one mutation per Graph page
 * instead of one per file, which keeps huge initial crawls inside action
 * limits). `runId` (2026-11-12): the sync run, whose batch the files join. */
export const upsertDiscoveredBatch = internalMutation({
  args: { items: v.array(v.object(upsertFields)), runId: v.optional(v.id("oneDriveSyncRuns")) },
  handler: async (ctx, args): Promise<number> => {
    let inserted = 0;
    let unchanged = 0;
    const groups = new Set<string>();
    const now = Date.now();
    const run = args.runId ? await ctx.db.get(args.runId) : null;
    const batchId = run?.batchId;
    for (const item of args.items.slice(0, 250)) {
      if ((await upsertDiscovered(ctx, item, groups, { batchId, now })) !== null) inserted++;
      else unchanged++;
    }
    await changeBatch(ctx, batchId, { added: inserted, alreadyHere: unchanged }, now, inserted + unchanged > 0);
    // The batch already read up to 250 rows: schedule every group it touched.
    await recomputeGroups(ctx, groups, MANY_ROWS);
    return inserted;
  },
});

/** Graph delta reported the item deleted — retire it from the queue. */
export const markDriveItemRemoved = internalMutation({
  args: { driveItemId: v.string() },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("ingestionItems")
      .withIndex("by_driveItemId", (q) => q.eq("driveItemId", args.driveItemId))
      .unique();
    if (!existing) return null;
    if (existing.status === "approved") {
      const { after } = await patchItem(ctx, existing, {
        extractNote:
          "Deleted in OneDrive after approval — the Brain still holds it; revoke from the Brain page if unwanted",
        updatedAt: Date.now(),
      });
      // Only an old row the write settled can have moved group.
      await recomputeGroups(ctx, pairGroupsTouched(existing, after), ONE_ROW);
      return null;
    }
    if (existing.status === "rejected" || existing.status === "deleted") return null;
    const { after } = await patchItem(ctx, existing, {
      // A file gone before it was read is no longer waited for by its batch.
      ...(await finishBatchRead(ctx, existing, false)),
      status: "rejected",
      pairStatus: undefined,
      reviewNote: DELETED_IN_ONEDRIVE_NOTE,
      updatedAt: Date.now(),
    });
    // The old group, and the new one if settling an old row moved it.
    await recomputeGroups(ctx, [after.pairGroupKey, existing.pairGroupKey], ONE_ROW);
    return null;
  },
});

export const getItem = internalQuery({
  args: { itemId: v.id("ingestionItems") },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.itemId);
  },
});

/**
 * Attach stored bytes to a staged item and hand it to extraction in its own
 * action: the upload route's step (attachUpload) and the Import page's
 * (stageImportFiles) are this one function. Adds the pair groups the write
 * touched to `groups`. False when the item is not waiting for its bytes.
 */
async function attachStored(
  ctx: MutationCtx,
  item: Doc<"ingestionItems"> | null,
  storageId: Id<"_storage">,
  delayMs: number,
  groups: Set<string>
): Promise<boolean> {
  if (!item || item.status !== "discovered") return false;
  const { after } = await patchItem(ctx, item, {
    storageId,
    status: "fetched",
    updatedAt: Date.now(),
  });
  // Only an old row the write settled can have moved group.
  for (const key of pairGroupsTouched(item, after)) groups.add(key);
  await scheduleRead(ctx, item._id, delayMs);
  return true;
}

/**
 * Path B (crawler upload), and each PDF of the Graph path since 2026-10-26:
 * attach stored bytes and hand off to extraction in its own action.
 */
export const attachUpload = internalMutation({
  args: {
    itemId: v.id("ingestionItems"),
    storageId: v.id("_storage"),
    delayMs: v.optional(v.number()),
    expectedContentHash: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const groups = new Set<string>();
    const item = await ctx.db.get(args.itemId);
    if (
      !item ||
      (args.expectedContentHash !== undefined && item.contentHash !== args.expectedContentHash)
    ) {
      if (item?.storageId !== args.storageId) {
        await ctx.storage.delete(args.storageId);
      }
      return null;
    }
    if (!(await attachStored(ctx, item, args.storageId, args.delayMs ?? 0, groups))) {
      if (item.storageId !== args.storageId) {
        await ctx.storage.delete(args.storageId);
      }
      return null;
    }
    await recomputeGroups(ctx, groups, ONE_ROW);
    return null;
  },
});

export const takeUnprocessedItems = internalQuery({
  args: { limit: v.number() },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(1, Math.floor(args.limit)), 50);
    return await ctx.db
      .query("ingestionItems")
      .withIndex("by_status", (q) => q.eq("status", "discovered"))
      .take(limit);
  },
});

export const markItemProcessed = internalMutation({
  args: {
    itemId: v.id("ingestionItems"),
    storageId: v.id("_storage"),
    expectedContentHash: v.optional(v.string()),
    text: v.optional(v.string()),
    textStorageId: v.optional(v.id("_storage")),
    extractNote: v.optional(v.string()),
    // 2026-11-11 (Import sheet, phase 2): the CRA science code the
    // extraction read from the full text (lib/scienceCodeFromText.ts), if any.
    documentScienceCode: v.optional(v.string()),
    // 2026-11-16 (writers from initials): the names after a writer cue in
    // the full text (shared/writerNameFromText.ts), [] when there are none.
    documentWriterNames: v.optional(v.array(v.string())),
    // 2026-11-24: client-side technical contacts from CRA Schedule 60 Section C
    // (shared/pdSectionC.ts), [] when none were found.
    documentClientNames: v.optional(v.array(documentClientNameValidator)),
    // 2026-11-17: whether the extraction cut the text at the import's limit.
    textCut: v.optional(v.boolean()),
    // 2026-12-01: SHA-256 of normalized extracted text for version-chain comparison.
    extractedTextHash: v.optional(v.string()),
    // 2026-12-01: Section A Claimant name and Line 200 title read from the file.
    documentClaimantName: v.optional(v.string()),
    documentTitle: v.optional(v.string()),
    // 2026-12-01: OOXML revision and comment counts for preview fidelity warnings.
    trackChangeCount: v.optional(v.number()),
    commentCount: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const item = await ctx.db.get(args.itemId);
    // Compare-and-set: never clobber a concurrent admin decision (e.g. a
    // reject that landed while this item's download was in flight) or attach
    // extracted text from an older file version to newer bytes.
    const staleStatus = !item || (item.status !== "discovered" && item.status !== "fetched");
    const staleHash =
      Boolean(item) &&
      args.expectedContentHash !== undefined &&
      item!.contentHash !== args.expectedContentHash;
    const staleStorage =
      Boolean(item) &&
      args.expectedContentHash !== undefined &&
      item!.status === "fetched" &&
      item!.storageId !== undefined &&
      item!.storageId !== args.storageId;
    if (staleStatus || staleHash || staleStorage) {
      if (args.textStorageId && item?.textStorageId !== args.textStorageId) {
        await ctx.storage.delete(args.textStorageId);
      }
      return null;
    }
    const current = item!;
    // A final PD keeps the code its text gives, unless a person set one.
    const documentCode = normalizeCraScienceCode(args.documentScienceCode);
    const category = current.category ?? pathFieldsFor(current.path, current.name, current).category;
    const personCode =
      current.scienceCodeSource === "person" || (current.editedLabels ?? []).includes("scienceCode");
    const scienceCode =
      category === "final_pd" && documentCode !== undefined && !personCode
        ? { scienceCode: documentCode, scienceCodeSource: "document" as const }
        : {};
    const isPdCategory =
      category === "final_pd" || category === "review_copy" || category === "draft";
    const documentTitle = args.documentTitle?.trim() ? cleanPdTitle(args.documentTitle) : undefined;
    const pdTitlePatch =
      isPdCategory && documentTitle && !(current.editedLabels ?? []).includes("pdTitle")
        ? { pdTitle: documentTitle }
        : {};
    const claimantName = args.documentClaimantName?.trim().slice(0, 200) || undefined;
    await writeIngestionItemText(ctx, current._id, args.text);
    const { after } = await patchItem(ctx, current, {
      ...scienceCode,
      ...pdTitlePatch,
      ...(await finishBatchRead(ctx, current, false)),
      storageId: args.storageId,
      text: undefined,
      textLength: args.text !== undefined ? (args.text.trim() ? args.text.length : 0) : undefined,
      textStorageId: args.textStorageId,
      extractNote: args.extractNote,
      textCut: args.textCut,
      extractedTextHash: args.extractedTextHash,
      documentClaimantName: claimantName,
      trackChangeCount: args.trackChangeCount,
      commentCount: args.commentCount,
      // Kept for every file (its category may change); only a final PD,
      // draft or review copy names its writer (settleWithWriter).
      documentWriterNames:
        args.documentWriterNames === undefined ? undefined : cleanDocumentWriterNames(args.documentWriterNames),
      documentClientNames:
        args.documentClientNames === undefined ? undefined : cleanDocumentClientNames(args.documentClientNames),
      // No text (pdf/legacy .doc) still lands in review so the admin can see
      // the file exists and chase a readable copy; it just can't be approved.
      status: "pending_review",
      error: undefined,
      readJobId: undefined,
      readRetriedAt: undefined,
      updatedAt: Date.now(),
    });
    // 2026-12-10: the group is rechecked once after a short quiet spell,
    // shared by every read that finishes in it meanwhile, instead of each
    // read re-reading the whole group (and conflicting with the others).
    await schedulePairRecheck(ctx, [after.pairGroupKey, current.pairGroupKey]);
    return null;
  },
});

export const markItemFailed = internalMutation({
  args: {
    itemId: v.id("ingestionItems"),
    error: v.string(),
    expectedContentHash: v.optional(v.string()),
    expectedStorageId: v.optional(v.id("_storage")),
  },
  handler: async (ctx, args) => {
    const item = await ctx.db.get(args.itemId);
    // Only in-flight items (discovered/fetched) can fail extraction; never let
    // a late error clobber an already-extracted pending_review or approved row.
    if (!item || (item.status !== "discovered" && item.status !== "fetched")) {
      return null;
    }
    if (args.expectedContentHash !== undefined && item.contentHash !== args.expectedContentHash) {
      return null;
    }
    if (args.expectedStorageId !== undefined && item.storageId !== args.expectedStorageId) {
      return null;
    }
    await failRead(ctx, item, args.error);
    return null;
  },
});

/**
 * Marks an in-flight file as not readable, with why; its batch counts it as
 * done. `pairing` "now" recomputes its pair group in this mutation; "later"
 * leaves it to the shared delayed recheck (schedulePairRecheck), for a
 * caller that fails many files in one mutation.
 */
async function failRead(
  ctx: MutationCtx,
  item: Doc<"ingestionItems">,
  error: string,
  pairing: "now" | "later" = "now"
) {
  const { after } = await patchItem(ctx, item, {
    ...(await finishBatchRead(ctx, item, true)),
    status: "failed",
    pairStatus: undefined,
    error: error.slice(0, 500),
    readJobId: undefined,
    readRetriedAt: undefined,
    updatedAt: Date.now(),
  });
  // Failure changes the group's live membership: a failed lone PD must
  // surface the transcript's missing_pd gap, and vice versa.
  if (pairing === "later") await schedulePairRecheck(ctx, [after.pairGroupKey, item.pairGroupKey]);
  else await recomputeGroups(ctx, [after.pairGroupKey, item.pairGroupKey], ONE_ROW);
}

// ─── Reads that stopped (2026-12-10, Import at real scale) ─────────────────
// A read can end without a result: the action ran out of time or memory, or
// a deploy restarted it, so no catch block marked the file. Such a file
// stayed "fetched" (being read) for ever. The sweep sends it back to be read
// once, then marks it failed with the reason "reading stopped", so its batch
// settles and the admin sees why.

/** The error a file gets when its read stopped twice. */
export const READING_STOPPED = "reading stopped";
/** A "fetched" file with no read job on record is stuck after this long. */
const READ_STUCK_NO_JOB_MS = 2 * 60 * 60_000;
/** A "fetched" file is looked at by the sweep only after this long. */
const READ_STUCK_MIN_MS = 10 * 60_000;
/** Files one sweep run looks at. */
const READ_SWEEP_ROWS = 200;
/** Files one sweep run sends back or fails, before it schedules itself again. */
const READ_SWEEP_FIXES = 25;

/** True when a "fetched" file's read is over (or never was) and gave no result. */
async function readStopped(ctx: MutationCtx, item: Doc<"ingestionItems">, now: number): Promise<boolean> {
  if (!item.readJobId) return now - item.updatedAt > READ_STUCK_NO_JOB_MS;
  const job = await ctx.db.system.get("_scheduled_functions", item.readJobId);
  if (!job) return true;
  return job.state.kind !== "pending" && job.state.kind !== "inProgress";
}

/**
 * The stuck-read sweep (crons.ts, every 15 minutes): a "fetched" file whose
 * read ended without a result is sent back to be read once, and failed
 * with READING_STOPPED the next time.
 *
 * Read limits: one run reads at most READ_SWEEP_ROWS "fetched" rows (they
 * hold no text yet) and their read jobs, and fails at most READ_SWEEP_FIXES
 * files. A failed file's pair group is rechecked later
 * (schedulePairRecheck, two groups a run), never here: a group read takes
 * up to 300 rows of about 10 KB, so 25 groups in one run could read about
 * 75 MB, far past a mutation's 16 MiB read limit.
 */
export const reapStuckReads = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db
      .query("ingestionItems")
      .withIndex("by_status_and_updatedAt", (q) => q.eq("status", "fetched").lt("updatedAt", now - READ_STUCK_MIN_MS))
      .take(READ_SWEEP_ROWS);
    let fixed = 0;
    for (const item of rows) {
      if (fixed >= READ_SWEEP_FIXES) break;
      if (!(await readStopped(ctx, item, now))) continue;
      fixed += 1;
      if (item.readRetriedAt === undefined && item.storageId) {
        await ctx.db.patch(item._id, { readRetriedAt: now, updatedAt: now });
        await scheduleRead(ctx, item._id, fixed * STAGED_PDF_SPACING_MS);
      } else {
        await failRead(ctx, item, READING_STOPPED, "later");
      }
    }
    if (fixed >= READ_SWEEP_FIXES) await ctx.scheduler.runAfter(0, internal.ingestion.reapStuckReads, {});
    return null;
  },
});

// ─── Adding files on the Import page (2026-11-12) ───────────────────────────
// The page's drop and Add files: the browser hashes each file (SHA-256),
// asks which are already here (importFilesHere) so their bytes are never
// sent, starts a batch (startImportBatch), uploads the rest a few at a time
// through upload URLs and stages each group it uploaded (stageImportFiles),
// then says it has finished (finishImportBatch). Staging goes through the
// upload route's own steps (uploadUpsertFields, upsertDiscovered,
// attachStored), so a file is classified, labelled, read and counted the
// same whichever way it arrives. Files only ever land in Import, for an
// admin to review: nothing here reaches the Brain, a company or a project.

/** Files one importFilesHere call may ask about. */
const HERE_CHECK_MAX = 500;
/** Files one stageImportFiles call may stage. */
const STAGE_FILES_MAX = 50;
/** Upload URLs one generateImportUploadUrls call gives. */
const UPLOAD_URLS_MAX = 25;
/** Skips one recordImportSkips call records. */
const SKIPS_MAX = 200;
/** Files one page batch may send. */
const PAGE_BATCH_MAX_FILES = 20_000;
/** PDFs staged together are read this far apart, like a put back's (PUT_BACK_READ_SPACING_MS). */
const STAGED_PDF_SPACING_MS = 2_000;
/** Rows with the same bytes looked at when reusing stored bytes. */
const SAME_BYTES_ROWS_READ = 10;

const SHA256_HEX = /^[a-f0-9]{64}$/;

/** Hex of a stored file's sha256, which Convex gives as hex or base64. */
function storedSha256Hex(stored: string): string {
  if (SHA256_HEX.test(stored.toLowerCase())) return stored.toLowerCase();
  try {
    return [...atob(stored)].map((char) => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  } catch {
    return "";
  }
}

/** An upload URL for the Import page's files. Admin only. */
export const generateUploadUrl = mutation({
  args: {},
  returns: v.string(),
  handler: async (ctx) => {
    await assertAdmin(ctx);
    return await ctx.storage.generateUploadUrl();
  },
});

/** A count argument that must be a whole number from 1 to `max`. */
function wholeCount(value: number, max: number, what: string): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    domainError("INVALID_INPUT", `Ask for 1 to ${max} ${what} at once.`);
  }
  return value;
}

/**
 * Upload URLs for the Import page (2026-12-10): up to 25 at once, so the
 * browser sends several files side by side. Admin only.
 */
export const generateImportUploadUrls = mutation({
  args: { count: v.number() },
  returns: v.array(v.string()),
  handler: async (ctx, args) => {
    await assertAdmin(ctx);
    const count = wholeCount(args.count, UPLOAD_URLS_MAX, "upload links");
    const urls: string[] = [];
    for (let i = 0; i < count; i++) urls.push(await ctx.storage.generateUploadUrl());
    return urls;
  },
});

/**
 * A stored original holding these bytes (SHA-256 hex) and this size, or
 * null. Checked against the stored file's own hash, so a row's claim is
 * never trusted: Graph rows keep another kind of hash.
 */
async function storedBytesFor(
  ctx: QueryCtx | MutationCtx,
  hash: string,
  size?: number
): Promise<{ storageId: Id<"_storage">; size: number } | null> {
  const rows = await ctx.db
    .query("ingestionItems")
    .withIndex("by_contentHash", (q) => q.eq("contentHash", hash))
    .take(SAME_BYTES_ROWS_READ);
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row.storageId || seen.has(row.storageId)) continue;
    seen.add(row.storageId);
    const stored = await ctx.db.system.get("_storage", row.storageId);
    if (!stored || storedSha256Hex(stored.sha256) !== hash) continue;
    if (size !== undefined && stored.size !== size) continue;
    return { storageId: row.storageId, size: stored.size };
  }
  return null;
}

/** True for a row that still waits for its bytes: an upload that never finished. */
function waitsForBytes(row: Doc<"ingestionItems">): boolean {
  return row.status === "discovered" && !row.storageId;
}

/** True for a row on the Deleted tab: deleted, or turned down (rejected). */
function onDeletedTab(row: Doc<"ingestionItems">): boolean {
  return row.status === "deleted" || row.status === "rejected";
}

/** Hash characters a page file's own key adds to its path (pageItemKey). */
const PAGE_KEY_HASH_CHARS = 12;

/** The keys a page file with this path may be staged under, plain key first. */
function pageKeys(relPath: string, hash: string): string[] {
  const plain = `local:${relPath}`;
  return [plain, `${plain}#${hash.slice(0, PAGE_KEY_HASH_CHARS)}`, `${plain}#${hash}`];
}

/**
 * True for an approved row whose bytes changed after approval to exactly
 * these (2026-12-10, Import fix round 1): the change is already flagged for
 * review, so the same changed bytes are "here", not sent again.
 */
function changedAfterApprovalTo(
  row: Doc<"ingestionItems">,
  seen: { hash?: string; size: number; mtime?: number }
): boolean {
  if (row.status !== "approved" || row.changedAfterApprovalHash === undefined) return false;
  if (seen.hash) return row.changedAfterApprovalHash === seen.hash;
  return (
    row.changedAfterApprovalSize === seen.size &&
    seen.mtime !== undefined &&
    Math.abs(row.lastModifiedAt - seen.mtime) < SAME_MTIME_MS
  );
}

/**
 * The row this path and these bytes are already staged as on the page, or
 * null. Walks pageItemKey's keys in order and stops at the first free one.
 * An approved row whose bytes changed to these ones counts as theirs.
 */
async function pageRowFor(ctx: QueryCtx | MutationCtx, relPath: string, hash: string) {
  for (const key of pageKeys(relPath, hash)) {
    const row = await ctx.db
      .query("ingestionItems")
      .withIndex("by_driveItemId", (q) => q.eq("driveItemId", key))
      .unique();
    if (!row) return null;
    if (row.contentHash === hash || changedAfterApprovalTo(row, { hash, size: row.size })) return row;
  }
  return null;
}

/**
 * The key a file added on the Import page is staged under (2026-11-12). On
 * the page the same path is the same file only when the bytes are the same
 * too: two files called "Report.docx", dropped on their own, share a path
 * but are two files. So the first file with a path keeps the plain key
 * ("local:<path>"), and a file whose path a row already has with other
 * bytes gets a row of its own, keyed by its path and the start of its hash.
 * The row already there is never touched, whatever tab it is on, and the
 * path and name the admin sees stay as dropped. The same bytes again find
 * their own row, which says they are already here. The key ends after the
 * file's type, so no path the uploader sends can ever be one of these.
 * Null when each key is held by other bytes (in practice never).
 */
async function pageItemKey(ctx: MutationCtx, relPath: string, hash: string): Promise<string | null> {
  for (const key of pageKeys(relPath, hash)) {
    const row = await ctx.db
      .query("ingestionItems")
      .withIndex("by_driveItemId", (q) => q.eq("driveItemId", key))
      .unique();
    // An approved row whose bytes changed to these ones is theirs too, as
    // pageRowFor (and so importFilesHere) says: no second row for them.
    if (!row || row.contentHash === hash || changedAfterApprovalTo(row, { hash, size: row.size })) return key;
  }
  return null;
}

const hereStateValidator = v.union(
  v.literal("here"),
  v.literal("bytes_known"),
  v.literal("new"),
  v.literal("in_deleted")
);

/**
 * What the page should do with each file before it sends any bytes
 * (2026-12-10). A file is "here" only when a row on To review or Approved
 * (or one being read) has the same path and the same bytes: skip it.
 * "in_deleted": a deleted or turned-down row has this path and these
 * bytes; the page offers Put back instead of sending it. "bytes_known": no
 * row has this path with these bytes, but a stored original with these
 * bytes exists, so the page stages it with no upload and the server reuses
 * those bytes. "new": send it. A file that could not be read is not here:
 * staging it again reads it again. At most 500 files. Admin only.
 */
export const importFilesHere = query({
  args: { files: v.array(v.object({ path: v.string(), hash: v.string(), size: v.number() })) },
  returns: v.array(
    v.object({ path: v.string(), state: hereStateValidator, itemId: v.optional(v.id("ingestionItems")) })
  ),
  handler: async (ctx, args) => {
    await assertAdmin(ctx);
    if (args.files.length > HERE_CHECK_MAX) {
      domainError("INVALID_INPUT", `Ask about at most ${HERE_CHECK_MAX} files at once.`);
    }
    const known = new Map<string, boolean>();
    const results: Array<{ path: string; state: Infer<typeof hereStateValidator>; itemId?: Id<"ingestionItems"> }> = [];
    for (const file of args.files) {
      const relPath = sanitizeRelPath(file.path);
      const hash = file.hash.toLowerCase();
      if (!relPath || !SHA256_HEX.test(hash)) {
        results.push({ path: file.path, state: "new" });
        continue;
      }
      const row = await pageRowFor(ctx, relPath, hash);
      if (row && onDeletedTab(row)) {
        results.push({ path: file.path, state: "in_deleted", itemId: row._id });
        continue;
      }
      if (row && row.status !== "failed" && !waitsForBytes(row)) {
        results.push({ path: file.path, state: "here", itemId: row._id });
        continue;
      }
      const knownKey = `${hash}:${file.size}`;
      if (!known.has(knownKey)) known.set(knownKey, (await storedBytesFor(ctx, hash, file.size)) !== null);
      results.push({ path: file.path, state: known.get(knownKey) ? "bytes_known" : "new" });
    }
    return results;
  },
});

/** The page's batch, refused unless it is the caller's own. */
async function ownPageBatch(
  ctx: MutationCtx,
  batchId: Id<"importBatches">,
  admin: string
): Promise<Doc<"importBatches">> {
  const batch = await ctx.db.get(batchId);
  if (!batch || batch.source !== "page" || batch.addedBy !== admin) {
    domainError("INVALID_INPUT", "These files belong to another upload. Add them again.");
  }
  return batch;
}

function countArg(value: number, max: number): number {
  return Number.isFinite(value) ? Math.min(Math.max(0, Math.floor(value)), max) : 0;
}

/**
 * Starts a batch for files the signed-in admin dropped or picked: how many
 * the browser will send, and how many it left out as already here.
 */
export const startImportBatch = mutation({
  args: { toSend: v.number(), alreadyHere: v.number() },
  returns: v.id("importBatches"),
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const now = Date.now();
    const toSend = countArg(args.toSend, PAGE_BATCH_MAX_FILES);
    return await ctx.db.insert("importBatches", {
      source: "page",
      addedBy: admin as Id<"users">,
      startedAt: now,
      lastFileAt: now,
      toSend,
      sendingDone: toSend === 0,
      added: 0,
      alreadyHere: countArg(args.alreadyHere, PAGE_BATCH_MAX_FILES),
      failed: 0,
      read: 0,
      couldNotRead: 0,
    });
  },
});

const stageOutcomeValidator = v.object({
  path: v.string(),
  outcome: v.union(v.literal("staged"), v.literal("already_here"), v.literal("in_deleted"), v.literal("refused")),
  reason: v.optional(v.string()),
  itemId: v.optional(v.id("ingestionItems")),
});
type StageOutcome = Infer<typeof stageOutcomeValidator>;

const importContextValidator = v.object({
  companyName: v.optional(v.string()),
  fiscalYearLabel: v.optional(v.string()),
  category: v.optional(ingestionCategoryValidator),
});

/** One file to stage, from the page or the uploader. */
type StageFile = {
  path: string;
  lastModifiedAt: number;
  hash: string;
  storageId?: Id<"_storage">;
  context?: ImportContext;
};

/**
 * Who is staging: the page (the admin's own batch, keys from pageItemKey)
 * or the desktop uploader (its run's batch, keyed "local:<path>").
 */
type StageSource =
  | { via: "page"; admin: Id<"users">; batch: Doc<"importBatches"> }
  | { via: "uploader"; batchId: Id<"importBatches"> };

/** What one staging call did, for the batch's counters and pairing. */
type StageTally = { added: number; alreadyHere: number; pdfs: number; groups: Set<string> };

/**
 * Stages one file (2026-12-10; the page's and the uploader's staging are
 * this one function). The server trusts nothing the caller says.
 *
 * With a storageId the stored file must first be this caller's own upload:
 * there, uploaded within the hour (and since the page's batch started), held
 * by no row and claimed by nobody else. One that fails that check is refused
 * and never deleted. Without a storageId the bytes must already be stored
 * (importFilesHere said "bytes_known"): those bytes are reused, never copied.
 * Then the path is cleaned and checked, its type, size and junk rules
 * applied and the bytes' SHA-256 must be the one claimed; a refused upload
 * of the caller's own is deleted. The page's context (company, fiscal year,
 * category) wins over the path. Same path and same bytes on To review or
 * Approved: already here. Same path and same bytes on the Deleted tab:
 * in_deleted, and the row is left as it is (Put back brings it back).
 * Anything else is written once as "fetched" with its bytes, and its read
 * is scheduled.
 */
async function stageOne(ctx: MutationCtx, source: StageSource, file: StageFile, tally: StageTally): Promise<StageOutcome> {
  const now = Date.now();
  const hash = file.hash.toLowerCase();
  const refused = (reason: string): StageOutcome => ({ path: file.path, outcome: "refused", reason });
  let stored: { size: number; sha256?: string };
  let storageId: Id<"_storage">;
  let ownUpload: boolean;
  if (file.storageId) {
    const meta = await ctx.db.system.get("_storage", file.storageId);
    if (!meta || now - meta._creationTime > FRESH_UPLOAD_MS) return refused("missing");
    // The browser uploads a batch's files after it starts the batch.
    if (source.via === "page" && meta._creationTime < source.batch.startedAt) return refused("not_this_batch");
    const claim = await uploadClaimFor(ctx, file.storageId);
    const claimedByOther = claim && (source.via === "uploader" || claim.userId !== source.admin);
    if (claimedByOther || (await isStorageReferenced(ctx, file.storageId))) {
      // A call sent again after its reply was lost: the row this path and
      // these bytes map to already holds this upload, so the file is here.
      // Not counted again: the first call counted it.
      const held = await rowHoldingUpload(ctx, source, file.path, hash, file.storageId);
      if (held) return { path: file.path, outcome: onDeletedTab(held) ? "in_deleted" : "already_here", itemId: held._id };
      return refused("in_use");
    }
    stored = meta;
    storageId = file.storageId;
    ownUpload = true;
  } else {
    if (!SHA256_HEX.test(hash)) return refused("hash");
    const reuse = await storedBytesFor(ctx, hash);
    if (!reuse) return refused("bytes_missing");
    stored = { size: reuse.size };
    storageId = reuse.storageId;
    ownUpload = false;
  }
  // From here a refused upload of the caller's own is deleted.
  const refuse = async (reason: string): Promise<StageOutcome> => {
    if (ownUpload) await ctx.storage.delete(storageId);
    return refused(reason);
  };
  const relPath = sanitizeRelPath(file.path);
  if (!relPath) return await refuse("path");
  if (source.via === "uploader" && !uploaderPathShape(relPath)) return await refuse("path");
  if (isJunkPath(relPath)) return await refuse("junk");
  const name = relPath.split("/").pop()!;
  if (!INGEST_EXTENSIONS.has(extensionOf(name))) return await refuse("type");
  if (!SHA256_HEX.test(hash)) return await refuse("hash");
  if (stored.size === 0) return await refuse("empty");
  if (stored.size > maxFileBytesFor(name, "upload_url")) return await refuse("size");
  if (stored.sha256 !== undefined && storedSha256Hex(stored.sha256) !== hash) return await refuse("hash");
  const effectivePath = contextPath(relPath, file.context);
  if (!effectivePath) return await refuse("path");
  const key = source.via === "page" ? await pageItemKey(ctx, relPath, hash) : `local:${relPath}`;
  if (key === null) return await refuse("path_taken");
  const existing = await ctx.db
    .query("ingestionItems")
    .withIndex("by_driveItemId", (q) => q.eq("driveItemId", key))
    .unique();
  // Same path, same bytes, deleted or turned down: never brought back
  // silently, and never reported as already here.
  if (existing && existing.contentHash === hash && onDeletedTab(existing)) {
    if (ownUpload) await ctx.storage.delete(storageId);
    return { path: file.path, outcome: "in_deleted", itemId: existing._id };
  }
  // The page sending the same bytes again with no context (a second drop
  // of a loose file) keeps the path the row was staged under, so the
  // company and year an earlier drop gave are not lost.
  const storedPath =
    source.via === "page" && !file.context && existing && existing.contentHash === hash ? existing.path : effectivePath;
  const fields = {
    ...uploadUpsertFields(storedPath, stored.size, file.lastModifiedAt, hash),
    driveItemId: key,
  };
  const readDelayMs = extensionOf(name) === "pdf" ? tally.pdfs * STAGED_PDF_SPACING_MS : 0;
  const batchId = source.via === "page" ? source.batch._id : source.batchId;
  const id = await upsertDiscovered(ctx, fields, tally.groups, {
    batchId,
    now,
    resumeMissingBytes: true,
    storageId,
    readDelayMs,
    category: file.context?.category,
    companyName: contextCompanyName(file.context),
  });
  if (id === null) {
    // Same path, same bytes: already here. The upload is not needed.
    if (ownUpload) await ctx.storage.delete(storageId);
    tally.alreadyHere += 1;
    return { path: file.path, outcome: "already_here", ...(existing ? { itemId: existing._id } : {}) };
  }
  if (extensionOf(name) === "pdf") tally.pdfs += 1;
  tally.added += 1;
  return { path: file.path, outcome: "staged", itemId: id };
}

/**
 * The row that a file with this path and these bytes is staged as, when it
 * already holds this upload (a staging call sent again after its reply was
 * lost), or null.
 */
async function rowHoldingUpload(
  ctx: MutationCtx,
  source: StageSource,
  path: string,
  hash: string,
  storageId: Id<"_storage">
): Promise<Doc<"ingestionItems"> | null> {
  const relPath = sanitizeRelPath(path);
  if (!relPath || !SHA256_HEX.test(hash)) return null;
  const row =
    source.via === "page"
      ? await pageRowFor(ctx, relPath, hash)
      : await ctx.db
          .query("ingestionItems")
          .withIndex("by_driveItemId", (q) => q.eq("driveItemId", `local:${relPath}`))
          .unique();
  return row && row.storageId === storageId && row.contentHash === hash ? row : null;
}

/**
 * Stages up to 50 files the page uploaded (or whose bytes are already
 * stored) into the caller's batch, each through stageOne. Each file says
 * what happened to it. Admin only.
 */
export const stageImportFiles = mutation({
  args: {
    batchId: v.id("importBatches"),
    files: v.array(
      v.object({
        path: v.string(),
        name: v.string(),
        size: v.number(),
        lastModifiedAt: v.number(),
        hash: v.string(),
        storageId: v.optional(v.id("_storage")),
        context: v.optional(importContextValidator),
      })
    ),
  },
  returns: v.array(stageOutcomeValidator),
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const batch = await ownPageBatch(ctx, args.batchId, admin);
    if (args.files.length > STAGE_FILES_MAX) {
      domainError("INVALID_INPUT", `Stage at most ${STAGE_FILES_MAX} files at once.`);
    }
    const tally: StageTally = { added: 0, alreadyHere: 0, pdfs: 0, groups: new Set() };
    const source: StageSource = { via: "page", admin: admin as Id<"users">, batch };
    const outcomes: StageOutcome[] = [];
    for (const file of args.files) outcomes.push(await stageOne(ctx, source, file, tally));
    await changeBatch(ctx, args.batchId, { added: tally.added, alreadyHere: tally.alreadyHere }, Date.now(), true);
    // Many files: schedule every pair group they touched.
    await recomputeGroups(ctx, tally.groups, MANY_ROWS);
    return outcomes;
  },
});

/** The uploader's path rule (its old route's): a client folder and more, or a scheme-named PD on its own. */
function uploaderPathShape(relPath: string): boolean {
  const segments = relPath.split("/");
  return segments.length >= 2 || parsePdFilename(segments[0]!) !== null;
}

/**
 * The uploader's batch for a run (2026-12-10): the batch with its run id
 * when it sends one (made on first use), else the open quiet-gap batch.
 */
async function uploaderRunBatch(ctx: MutationCtx, batchKey: string | undefined, now: number): Promise<Id<"importBatches">> {
  const key = batchKey?.trim().slice(0, 200);
  if (!key) return await uploaderBatch(ctx, now);
  const found = await ctx.db
    .query("importBatches")
    .withIndex("by_source_and_batchKey", (q) => q.eq("source", "uploader").eq("batchKey", key))
    .first();
  if (found) return found._id;
  return await ctx.db.insert("importBatches", {
    source: "uploader",
    batchKey: key,
    startedAt: now,
    lastFileAt: now,
    added: 0,
    alreadyHere: 0,
    failed: 0,
    read: 0,
    couldNotRead: 0,
  });
}

const uploaderCheckStateValidator = v.union(
  v.literal("here"),
  v.literal("changed"),
  v.literal("new"),
  v.literal("in_deleted")
);

/** How far apart two modified times may be and still be the same file (file systems round them). */
const SAME_MTIME_MS = 2_000;

/**
 * The uploader's check before it hashes or sends anything (/ingestion/check):
 * matched by path (its key, "local:<path>"). "here" when the stored row has
 * the same size and modified time, or the same hash when one is given, and
 * it was read or is being read; "in_deleted" for the same file on the
 * Deleted tab; "changed" for anything else at that path (other bytes, a
 * file that could not be read, an upload that never finished); "new" for a
 * path with no row. An approved file whose bytes changed to these ones is
 * "here": the change is already flagged for review (changedAfterApprovalTo).
 */
export const uploaderCheck = internalQuery({
  args: { files: v.array(v.object({ path: v.string(), size: v.number(), mtime: v.number(), hash: v.optional(v.string()) })) },
  returns: v.array(v.object({ path: v.string(), state: uploaderCheckStateValidator })),
  handler: async (ctx, args) => {
    const results: Array<{ path: string; state: Infer<typeof uploaderCheckStateValidator> }> = [];
    for (const file of args.files.slice(0, HERE_CHECK_MAX)) {
      const relPath = sanitizeRelPath(file.path);
      const row = relPath
        ? await ctx.db
            .query("ingestionItems")
            .withIndex("by_driveItemId", (q) => q.eq("driveItemId", `local:${relPath}`))
            .unique()
        : null;
      if (!row) {
        results.push({ path: file.path, state: "new" });
        continue;
      }
      const hash = file.hash?.trim().toLowerCase();
      const same = hash
        ? row.contentHash === hash
        : row.size === file.size && Math.abs(row.lastModifiedAt - file.mtime) < SAME_MTIME_MS;
      const state = !same
        ? changedAfterApprovalTo(row, { hash, size: file.size, mtime: file.mtime })
          ? "here"
          : "changed"
        : onDeletedTab(row)
          ? "in_deleted"
          : row.status === "failed" || waitsForBytes(row)
            ? "changed"
            : "here";
      results.push({ path: file.path, state });
    }
    return results;
  },
});

/**
 * The uploader's staging (/ingestion/stage): up to 50 files it uploaded
 * through upload URLs (or whose bytes are already stored), into its run's
 * batch, each through stageOne. "already_here" is the route's "unchanged".
 */
export const stageUploaderFiles = internalMutation({
  args: {
    batchKey: v.optional(v.string()),
    files: v.array(
      v.object({
        path: v.string(),
        size: v.number(),
        mtime: v.number(),
        hash: v.string(),
        storageId: v.optional(v.string()),
      })
    ),
  },
  returns: v.array(stageOutcomeValidator),
  handler: async (ctx, args) => {
    // Nothing to stage: no batch is made (like recordUploaderSkips).
    if (args.files.length === 0) return [];
    const now = Date.now();
    const batchId = await uploaderRunBatch(ctx, args.batchKey, now);
    const tally: StageTally = { added: 0, alreadyHere: 0, pdfs: 0, groups: new Set() };
    const outcomes: StageOutcome[] = [];
    for (const file of args.files.slice(0, STAGE_FILES_MAX)) {
      const storageId = file.storageId === undefined ? undefined : ctx.db.system.normalizeId("_storage", file.storageId);
      if (file.storageId !== undefined && storageId === null) {
        outcomes.push({ path: file.path, outcome: "refused", reason: "missing" });
        continue;
      }
      outcomes.push(
        await stageOne(
          ctx,
          { via: "uploader", batchId },
          { path: file.path, lastModifiedAt: file.mtime, hash: file.hash, ...(storageId ? { storageId } : {}) },
          tally
        )
      );
    }
    await changeBatch(ctx, batchId, { added: tally.added, alreadyHere: tally.alreadyHere }, now, true);
    await recomputeGroups(ctx, tally.groups, MANY_ROWS);
    return outcomes;
  },
});

const importSkipReasonValidator = v.union(
  v.literal("file_type"),
  v.literal("too_large"),
  v.literal("empty"),
  v.literal("junk"),
  v.literal("unreadable"),
  v.literal("upload_failed"),
  v.literal("refused"),
  v.literal("in_deleted"),
  v.literal("excluded_folder"),
  v.literal("read_failed")
);

const importSkipInputValidator = v.object({
  path: v.string(),
  size: v.optional(v.number()),
  reason: importSkipReasonValidator,
  detail: v.optional(v.string()),
});

/** Rows with a page file's own keys (pageItemKey) looked at for an in_deleted skip. */
const SKIP_PAGE_KEYS_READ = 10;

/**
 * The row a file left out as "in_deleted" stands for (2026-12-10, Import fix
 * round 1): under its plain key ("local:<path>") or a page file's own key
 * for that path ("local:<path>#<hash>", pageItemKey). The skip has no hash,
 * so a row on the Deleted tab is preferred; else the first row found.
 */
async function skippedItemAt(ctx: MutationCtx, path: string): Promise<Doc<"ingestionItems"> | null> {
  const plain = `local:${path}`;
  const rows = [
    ...(await ctx.db
      .query("ingestionItems")
      .withIndex("by_driveItemId", (q) => q.eq("driveItemId", plain))
      .take(1)),
    // Every key that starts with "<plain>#": "$" is the character after "#".
    ...(await ctx.db
      .query("ingestionItems")
      .withIndex("by_driveItemId", (q) => q.gt("driveItemId", `${plain}#`).lt("driveItemId", `${plain}$`))
      .take(SKIP_PAGE_KEYS_READ)),
  ];
  return rows.find(onDeletedTab) ?? rows[0] ?? null;
}

/**
 * Records files a batch did not take in, with why (2026-12-10). A path is
 * stored as cleaned (or as sent, cut short, when nothing safe remains) and
 * only ever shown back to an admin. One row is kept per source ("page" or
 * "uploader") and path (Import fix round 1: every uploader run used to add
 * a row for every file it left out): a file left out again updates its row,
 * which moves to this batch. The batch's `skipped` counts the rows it holds,
 * so a row that moves here leaves its earlier batch's count. Returns how
 * many skips were recorded.
 */
async function recordSkips(
  ctx: MutationCtx,
  batchId: Id<"importBatches">,
  skips: Array<Infer<typeof importSkipInputValidator>>
): Promise<number> {
  const batch = await ctx.db.get(batchId);
  if (!batch) return 0;
  const now = Date.now();
  let recorded = 0;
  let joined = 0;
  const left = new Map<Id<"importBatches">, number>();
  for (const skip of skips.slice(0, SKIPS_MAX)) {
    const path = sanitizeRelPath(skip.path) ?? (skip.path.trim().slice(0, 1024) || "(no name)");
    const name = path.split("/").pop() ?? path;
    const item = skip.reason === "in_deleted" ? await skippedItemAt(ctx, path) : null;
    const row = definedFields({
      batchId,
      source: batch.source,
      path,
      name,
      extension: extensionOf(name),
      size: skip.size !== undefined && Number.isFinite(skip.size) && skip.size >= 0 ? skip.size : undefined,
      reason: skip.reason,
      detail: skip.detail?.trim().slice(0, 500) || undefined,
      itemId: item?._id,
      createdAt: now,
    });
    const existing = await ctx.db
      .query("importSkips")
      .withIndex("by_source_and_path", (q) => q.eq("source", batch.source).eq("path", path))
      .first();
    if (existing) {
      // A new row, not a replace: lists run newest first by creation time,
      // so a file left out again comes first again.
      await ctx.db.delete(existing._id);
      await ctx.db.insert("importSkips", row);
      if (existing.batchId !== batchId) {
        left.set(existing.batchId, (left.get(existing.batchId) ?? 0) + 1);
        joined += 1;
      }
    } else {
      await ctx.db.insert("importSkips", row);
      joined += 1;
    }
    recorded += 1;
  }
  for (const [earlierId, count] of left) {
    const earlier = await ctx.db.get(earlierId);
    if (earlier) await ctx.db.patch(earlierId, { skipped: Math.max(0, (earlier.skipped ?? 0) - count) });
  }
  if (recorded > 0) {
    await ctx.db.patch(batchId, { skipped: (batch.skipped ?? 0) + joined, lastFileAt: Math.max(batch.lastFileAt, now) });
  }
  return recorded;
}

/** Files the page did not take in, with why, for the caller's own batch. At most 200 at once. Admin only. */
export const recordImportSkips = mutation({
  args: { batchId: v.id("importBatches"), skips: v.array(importSkipInputValidator) },
  returns: v.number(),
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    await ownPageBatch(ctx, args.batchId, admin);
    if (args.skips.length > SKIPS_MAX) domainError("INVALID_INPUT", `Record at most ${SKIPS_MAX} skipped files at once.`);
    return await recordSkips(ctx, args.batchId, args.skips);
  },
});

/** The uploader's skipped files (/ingestion/skips), into its run's batch. */
export const recordUploaderSkips = internalMutation({
  args: { batchKey: v.optional(v.string()), skips: v.array(importSkipInputValidator) },
  returns: v.number(),
  handler: async (ctx, args) => {
    if (args.skips.length === 0) return 0;
    const batchId = await uploaderRunBatch(ctx, args.batchKey, Date.now());
    return await recordSkips(ctx, batchId, args.skips);
  },
});

const importSkipRowValidator = v.object({
  _id: v.id("importSkips"),
  batchId: v.id("importBatches"),
  path: v.string(),
  name: v.string(),
  extension: v.string(),
  size: v.optional(v.number()),
  reason: importSkipReasonValidator,
  detail: v.optional(v.string()),
  itemId: v.optional(v.id("ingestionItems")),
  createdAt: v.number(),
});

/** The most skipped files one importSkips page returns. */
const SKIPS_PAGE_MAX = 200;

/**
 * Files not taken in, newest first: one batch's, or every batch's when no
 * batch is given. Admin only.
 */
export const importSkips = query({
  args: { batchId: v.optional(v.id("importBatches")), paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(importSkipRowValidator),
  handler: async (ctx, args) => {
    await assertAdmin(ctx);
    const opts = boundedPage(args.paginationOpts, SKIPS_PAGE_MAX);
    const batchId = args.batchId;
    const result = batchId
      ? await ctx.db
          .query("importSkips")
          .withIndex("by_batchId", (q) => q.eq("batchId", batchId))
          .order("desc")
          .paginate(opts)
      : await ctx.db.query("importSkips").order("desc").paginate(opts);
    return {
      ...result,
      page: result.page.map((row) =>
        definedFields({
          _id: row._id,
          batchId: row.batchId,
          path: row.path,
          name: row.name,
          extension: row.extension,
          size: row.size,
          reason: row.reason,
          detail: row.detail,
          itemId: row.itemId,
          createdAt: row.createdAt,
        })
      ),
    };
  },
});

/**
 * The browser has finished sending its batch: `failed` files could not be
 * sent (it keeps them for "Try again", which reopens the batch).
 * `alreadyHere` (optional, Import fix round 1): files it found already here
 * after the batch started (a run sent page by page asks as it goes), added
 * to the batch's count.
 */
export const finishImportBatch = mutation({
  args: { batchId: v.id("importBatches"), failed: v.number(), alreadyHere: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    const batch = await ownPageBatch(ctx, args.batchId, admin);
    const alreadyHere = args.alreadyHere === undefined ? 0 : countArg(args.alreadyHere, PAGE_BATCH_MAX_FILES);
    await ctx.db.patch(args.batchId, {
      sendingDone: true,
      failed: countArg(args.failed, PAGE_BATCH_MAX_FILES),
      lastFileAt: Date.now(),
      ...(alreadyHere > 0 ? { alreadyHere: batch.alreadyHere + alreadyHere } : {}),
    });
    return null;
  },
});

/** "Try again": the browser sends the files that failed, into the same batch. */
export const reopenImportBatch = mutation({
  args: { batchId: v.id("importBatches") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const admin = await assertAdmin(ctx);
    await ownPageBatch(ctx, args.batchId, admin);
    await ctx.db.patch(args.batchId, { sendingDone: false, lastFileAt: Date.now() });
    return null;
  },
});

const batchSourceValidator = v.union(v.literal("page"), v.literal("uploader"), v.literal("onedrive"));

/** The person who added a batch, by name; null when none is on record. */
async function addedByName(ctx: QueryCtx, userId: string | undefined): Promise<string | null> {
  if (!userId) return null;
  const id = ctx.db.normalizeId("users", userId);
  return id ? (chatDisplayName(await ctx.db.get(id)) ?? null) : null;
}

/** Batches importActivity returns, newest file first. */
const ACTIVITY_BATCHES = 6;

/**
 * The latest batches by their last file, for the line under the toolbar:
 * the page decides with its own clock which one, if any, is still worth a
 * line (a query has no clock that moves). `mine`: the signed-in admin added it.
 */
export const importActivity = query({
  args: {},
  returns: v.union(
    v.null(),
    v.array(
      v.object({
        _id: v.id("importBatches"),
        source: batchSourceValidator,
        mine: v.boolean(),
        addedByName: v.union(v.null(), v.string()),
        startedAt: v.number(),
        lastFileAt: v.number(),
        toSend: v.optional(v.number()),
        sendingDone: v.boolean(),
        added: v.number(),
        alreadyHere: v.number(),
        failed: v.number(),
        read: v.number(),
        couldNotRead: v.number(),
        lastReadAt: v.optional(v.number()),
        // 2026-12-10: files not taken in (importSkips).
        skipped: v.number(),
      })
    )
  ),
  handler: async (ctx) => {
    const me = await adminOrNull(ctx);
    if (me === null) return null;
    const batches = await ctx.db.query("importBatches").withIndex("by_lastFileAt").order("desc").take(ACTIVITY_BATCHES);
    const rows = [];
    for (const batch of batches) {
      const reads = await batchReadTotals(ctx, batch);
      rows.push(
        definedFields({
          _id: batch._id,
          source: batch.source,
          mine: batch.addedBy === me,
          addedByName: await addedByName(ctx, batch.addedBy),
          startedAt: batch.startedAt,
          lastFileAt: batch.lastFileAt,
          toSend: batch.toSend,
          sendingDone: batch.sendingDone ?? batch.source !== "page",
          added: batch.added,
          alreadyHere: batch.alreadyHere,
          failed: batch.failed,
          read: reads.read,
          couldNotRead: reads.couldNotRead,
          lastReadAt: reads.lastReadAt,
          skipped: batch.skipped ?? 0,
        })
      );
    }
    return rows;
  },
});

/** The most History rows one page asks for ("Show 25 more" asks for 25). */
const HISTORY_PAGE_MAX = 100;
/** History cursors: a batches cursor, then (once every batch is listed) where the old sync runs are up to. */
const HISTORY_BATCHES = "batches:";
const HISTORY_RUNS = "runs:";

const historyRowValidator = v.object({
  key: v.string(),
  startedAt: v.number(),
  source: batchSourceValidator,
  who: v.union(v.null(), v.string()),
  added: v.number(),
  // Null where nothing counted it (a OneDrive sync run from before batches).
  alreadyHere: v.union(v.null(), v.number()),
  couldNotRead: v.union(v.null(), v.number()),
  notSent: v.number(),
  // 2026-12-10: files not taken in, each listed by importSkips.
  skipped: v.number(),
});
type HistoryRow = Infer<typeof historyRowValidator>;

/** The old sync runs after `after` (a "startedAt:creationTime" cursor, or "" for the newest), up to `numItems`. */
async function legacySyncRuns(
  ctx: QueryCtx,
  after: string,
  numItems: number
): Promise<{ rows: HistoryRow[]; isDone: boolean; continueCursor: string }> {
  // Runs from before batches all started before the first batch: every run
  // since has its batch, and is that batch's row (startSync makes both at once).
  const firstBatch = await ctx.db.query("importBatches").withIndex("by_startedAt").order("asc").first();
  let bound: { startedAt: number; creationTime: number } | null = null;
  if (after) {
    const [startedAt, creationTime] = after.split(":").map(Number);
    if (!Number.isFinite(startedAt) || !Number.isFinite(creationTime)) throw new Error("InvalidCursor: not a History cursor");
    bound = { startedAt, creationTime };
  }
  const want = numItems + 1;
  const found: Doc<"oneDriveSyncRuns">[] = [];
  if (bound) {
    const { startedAt, creationTime } = bound;
    // Runs that started at the same time as the last one listed, then older.
    found.push(
      ...(await ctx.db
        .query("oneDriveSyncRuns")
        .withIndex("by_startedAt", (q) => q.eq("startedAt", startedAt).lt("_creationTime", creationTime))
        .order("desc")
        .take(want))
    );
  }
  if (found.length < want) {
    const below = bound?.startedAt ?? firstBatch?.startedAt;
    const older =
      below === undefined
        ? ctx.db.query("oneDriveSyncRuns").withIndex("by_startedAt")
        : ctx.db.query("oneDriveSyncRuns").withIndex("by_startedAt", (q) => q.lt("startedAt", below));
    found.push(...(await older.order("desc").take(want - found.length)));
  }
  const page = found.slice(0, numItems);
  const rows: HistoryRow[] = [];
  for (const run of page) {
    if (run.batchId) continue;
    rows.push({
      key: run._id,
      startedAt: run.startedAt,
      source: "onedrive",
      who: await addedByName(ctx, run.triggeredBy),
      added: run.discovered,
      alreadyHere: null,
      couldNotRead: null,
      notSent: 0,
      skipped: 0,
    });
  }
  const last = page.at(-1);
  return {
    rows,
    isDone: found.length <= numItems,
    continueCursor: last ? `${last.startedAt}:${last._creationTime}` : after,
  };
}

/**
 * The History tab, a page at a time (Greptile fix, 2026-11-17: "Show 25
 * more" reaches every row, not only the newest 500): one row per batch,
 * newest first, then the OneDrive sync runs from before batches (the old
 * page's sync log), which all started before the first batch. Batches are
 * paged with paginate, so a page keeps its rows while new batches arrive;
 * the page that lists the last batches also lists the first `numItems` old
 * runs, so a new batch never pushes one of those out between pages. Rows are
 * plain: a batch's files are not listed on their own (its files show on To
 * review, where the New filter shows what arrived lately).
 */
export const importHistory = query({
  args: { paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(historyRowValidator),
  handler: async (ctx, args) => {
    if ((await adminOrNull(ctx)) === null) return EMPTY_PAGE;
    const { numItems } = boundedPage(args.paginationOpts, HISTORY_PAGE_MAX);
    const cursor = args.paginationOpts.cursor ?? HISTORY_BATCHES;
    if (cursor.startsWith(HISTORY_RUNS)) {
      const runs = await legacySyncRuns(ctx, cursor.slice(HISTORY_RUNS.length), numItems);
      return { page: runs.rows, isDone: runs.isDone, continueCursor: HISTORY_RUNS + runs.continueCursor };
    }
    if (!cursor.startsWith(HISTORY_BATCHES)) throw new Error("InvalidCursor: not a History cursor");
    const batches = await ctx.db
      .query("importBatches")
      .withIndex("by_startedAt")
      .order("desc")
      .paginate({ numItems, cursor: cursor.slice(HISTORY_BATCHES.length) || null });
    const page: HistoryRow[] = [];
    for (const batch of batches.page) {
      page.push({
        key: batch._id,
        startedAt: batch.startedAt,
        source: batch.source,
        who: await addedByName(ctx, batch.addedBy),
        added: batch.added,
        alreadyHere: batch.alreadyHere,
        couldNotRead: (await batchReadTotals(ctx, batch)).couldNotRead,
        notSent: batch.failed,
        skipped: batch.skipped ?? 0,
      });
    }
    if (!batches.isDone) return { page, isDone: false, continueCursor: HISTORY_BATCHES + batches.continueCursor };
    const runs = await legacySyncRuns(ctx, "", numItems);
    return { page: [...page, ...runs.rows], isDone: runs.isDone, continueCursor: HISTORY_RUNS + runs.continueCursor };
  },
});

/**
 * A file is New for 24 hours (2026-11-12): clears the flag on files whose
 * time is up, through patchItem so the bands' New counts follow, a hundred
 * a run, scheduling the next run while more are due. A cron starts it.
 */
export const clearExpiredNew = internalMutation({
  args: {},
  returns: v.object({ cleared: v.number(), more: v.boolean() }),
  handler: async (ctx) => {
    const cutoff = Date.now() - NEW_FOR_MS;
    const rows = await ctx.db
      .query("ingestionItems")
      .withIndex("by_isNew_and_arrivedAt", (q) => q.eq("isNew", true).lt("arrivedAt", cutoff))
      .take(NEW_CLEAR_BATCH);
    for (const row of rows) await patchItem(ctx, row, { isNew: undefined });
    const more = rows.length === NEW_CLEAR_BATCH;
    if (more) await ctx.scheduler.runAfter(0, internal.ingestion.clearExpiredNew, {});
    return { cleared: rows.length, more };
  },
});

const LABEL_BACKFILL_DEFAULT_BATCH = 100;
const LABEL_BACKFILL_MAX_BATCH = 200;

/**
 * One-off, owner-run (2026-11-11): fills the Import sheet labels on rows
 * staged before they existed, and corrects any that no longer match the
 * stored path. Since phase 2 it also settles each row (sheetTab, needsCheck,
 * checkReasons, sortKey, and docKind, client, fiscal year and pairing key
 * from the path, as a move now does) and counts it into importCompanies
 * through patchItem. A label a person set is kept. An approved row is not
 * re-read from its path (a move does not change it either): it is only
 * settled, and one approved before the labels existed gets them from its
 * approved client and year. Settling moves a row staged with main's pairing
 * key ("<client folder>::<year folder>") to the new key ("<company
 * key>::<year>"). A final PD read with no science code gets the one its
 * stored text preview gives. One page per run; it schedules the next page
 * until the table is done. Status, review notes and updatedAt are left alone;
 * the pair groups a row left and joined are recomputed by scheduled
 * recomputePairs runs. A row that already matches is skipped.
 */
export const backfillIngestionLabels = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    batchSize: v.optional(v.number()),
  },
  returns: v.object({ scanned: v.number(), updated: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const requested = Number.isFinite(args.batchSize)
      ? Math.floor(args.batchSize!)
      : LABEL_BACKFILL_DEFAULT_BATCH;
    const batchSize = Math.min(Math.max(1, requested), LABEL_BACKFILL_MAX_BATCH);
    const page = await ctx.db
      .query("ingestionItems")
      .paginate({ cursor: args.cursor ?? null, numItems: batchSize });
    let updated = 0;
    const groups = new Set<string>();
    for (const item of page.page) {
      const { _id, _creationTime, ...stored } = item;
      const patch: Partial<IngestionItemFields> =
        item.status === "approved" ? {} : pathFieldsFor(item.path, item.name, item);
      Object.assign(patch, await previewScienceCodeForItem(ctx, item._id, settleItem({ ...stored, ...patch })));
      const { after, changed } = await patchItem(ctx, item, patch);
      if (!changed) continue;
      for (const key of pairGroupsTouched(item, after)) groups.add(key);
      updated += 1;
    }
    await recomputeGroups(ctx, groups, MANY_ROWS);
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.ingestion.backfillIngestionLabels, {
        cursor: page.continueCursor,
        batchSize,
      });
    }
    return { scanned: page.page.length, updated, done: page.isDone };
  },
});

const COUNTS_REBUILD_DEFAULT_PAGE = 100;
const COUNTS_REBUILD_MAX_PAGE = 200;
const COUNTS_REBUILD_MAX_RESTARTS = 3;

const countsRebuildProgressValidator = v.object({
  counts: importCountsValidator,
  displayName: v.string(),
  displayNameAt: v.number(),
  // The band row as it was when the first page was read.
  startedFrom: v.object({ id: v.id("importCompanies"), revision: v.number() }),
});

/**
 * Owner-run repair (2026-11-11): rebuild one company band's counts
 * (importCompanies) for one tab from its files. companyKey "" is the band for
 * files with no company. Reads one page of files per run in creation order
 * and schedules the next page with the running counts; the last page writes
 * the band, or deletes it when no file is left. If the band changed while it
 * paged (a file was written meanwhile), it starts again, up to three times,
 * rather than write counts that may miss that file.
 *
 * So that "changed" can always be seen, the first run makes sure the band row
 * exists: when it is missing it inserts one with zero counts (the sheet
 * queries skip a band with no files). Every later write to the band raises
 * its revision, or deletes the row when its total reaches zero, so a file
 * that moves in or out while it pages always shows at the end.
 */
export const rebuildImportCompanyCounts = internalMutation({
  args: {
    sheetTab: sheetTabValidator,
    companyKey: v.string(),
    cursor: v.optional(v.union(v.string(), v.null())),
    progress: v.optional(countsRebuildProgressValidator),
    restarts: v.optional(v.number()),
    pageSize: v.optional(v.number()),
  },
  returns: v.object({ scanned: v.number(), done: v.boolean(), written: v.boolean() }),
  handler: async (ctx, args) => {
    const requested = Number.isFinite(args.pageSize)
      ? Math.floor(args.pageSize!)
      : COUNTS_REBUILD_DEFAULT_PAGE;
    const pageSize = Math.min(Math.max(1, requested), COUNTS_REBUILD_MAX_PAGE);
    const restarts = args.restarts ?? 0;
    let band = await importCompanyRow(ctx, args.sheetTab, args.companyKey);
    if (!band && !args.progress) {
      const id = await ctx.db.insert("importCompanies", {
        sheetTab: args.sheetTab,
        companyKey: args.companyKey,
        displayName: "",
        ...emptyImportCounts(),
        hasCheck: false,
        revision: 1,
        updatedAt: Date.now(),
      });
      band = await ctx.db.get(id);
    }
    const marker = band ? { id: band._id, revision: band.revision } : null;
    const progress = args.progress ?? {
      counts: emptyImportCounts(),
      displayName: "",
      displayNameAt: -1,
      startedFrom: marker!,
    };

    const page = await ctx.db
      .query("ingestionItems")
      .withIndex("by_sheetTab_and_companyKey", (q) =>
        q
          .eq("sheetTab", args.sheetTab)
          .eq("companyKey", args.companyKey === NO_COMPANY_KEY ? undefined : args.companyKey)
      )
      .paginate({ cursor: args.cursor ?? null, numItems: pageSize });

    let { counts, displayName, displayNameAt } = progress;
    for (const item of page.page) {
      const share = countShareOf(item);
      if (!share) continue;
      counts = addShare(counts, share, 1);
      // The earliest file's spelling (pages run in creation order), used only
      // when the band has no name yet and no company has its key
      // (bandDisplayName, 2026-11-11 phase 3b fixes).
      if (item.clientName !== undefined && displayName === "") {
        displayName = item.clientName;
        displayNameAt = item._creationTime;
      }
    }
    const scanned = page.page.length;
    const base = { sheetTab: args.sheetTab, companyKey: args.companyKey, pageSize };

    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.ingestion.rebuildImportCompanyCounts, {
        ...base,
        cursor: page.continueCursor,
        progress: { counts, displayName, displayNameAt, startedFrom: progress.startedFrom },
        restarts,
      });
      return { scanned, done: false, written: false };
    }

    const started = progress.startedFrom;
    const unchanged = marker !== null && marker.id === started.id && marker.revision === started.revision;
    if (!unchanged) {
      if (restarts >= COUNTS_REBUILD_MAX_RESTARTS) {
        console.warn("rebuildImportCompanyCounts: the band kept changing; run it again later", {
          sheetTab: args.sheetTab,
          companyKey: args.companyKey,
        });
        // Leave no empty band behind.
        if (band && band.total <= 0) await ctx.db.delete(band._id);
        return { scanned, done: true, written: false };
      }
      await ctx.scheduler.runAfter(0, internal.ingestion.rebuildImportCompanyCounts, {
        ...base,
        restarts: restarts + 1,
      });
      return { scanned, done: false, written: false };
    }

    // A band has one row per tab and key; remove any extra a bad write left.
    const rows = await ctx.db
      .query("importCompanies")
      .withIndex("by_sheetTab_and_companyKey", (q) =>
        q.eq("sheetTab", args.sheetTab).eq("companyKey", args.companyKey)
      )
      .take(10);
    for (const extra of rows.slice(1)) await ctx.db.delete(extra._id);
    // The name: the company's with this key, else the band's own, else the
    // earliest file's spelling (bandDisplayName).
    await writeImportCompany(
      ctx,
      args.sheetTab,
      args.companyKey,
      rows[0] ?? null,
      counts,
      displayName === "" ? undefined : displayName,
      { checkCompany: true }
    );
    return { scanned, done: true, written: true };
  },
});

const TAB_REPAIR_DEFAULT_PAGE = 50;
const TAB_REPAIR_MAX_PAGE = 100;

/**
 * Owner-run repair (2026-11-11): rebuild every company band of one tab.
 * First it walks the distinct company keys of the tab's files through the
 * by_sheetTab_and_companyKey index (one read per key: the first file past
 * the last key) and schedules rebuildImportCompanyCounts for each, including
 * the no-company band. Then it walks the tab's band rows and deletes each one
 * whose company has no file left on the tab; a band that has files was
 * rebuilt by the first part. Each run handles up to `pageSize` keys or bands
 * and schedules the next run; `rebuildPageSize` is passed to the rebuilds.
 */
export const repairImportCompanyTab = internalMutation({
  args: {
    sheetTab: sheetTabValidator,
    // "files" (the default): the company keys after `afterKey` (absent at the
    // start, which also checks for files with no company). "bands": the band
    // rows from `cursor`.
    stage: v.optional(v.union(v.literal("files"), v.literal("bands"))),
    afterKey: v.optional(v.string()),
    cursor: v.optional(v.union(v.string(), v.null())),
    pageSize: v.optional(v.number()),
    rebuildPageSize: v.optional(v.number()),
  },
  returns: v.object({ rebuilds: v.number(), removed: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const requested = Number.isFinite(args.pageSize) ? Math.floor(args.pageSize!) : TAB_REPAIR_DEFAULT_PAGE;
    const pageSize = Math.min(Math.max(1, requested), TAB_REPAIR_MAX_PAGE);
    const base = {
      sheetTab: args.sheetTab,
      pageSize,
      ...(args.rebuildPageSize === undefined ? {} : { rebuildPageSize: args.rebuildPageSize }),
    };
    const filesOf = (companyKey: string) =>
      ctx.db
        .query("ingestionItems")
        .withIndex("by_sheetTab_and_companyKey", (q) =>
          q
            .eq("sheetTab", args.sheetTab)
            .eq("companyKey", companyKey === NO_COMPANY_KEY ? undefined : companyKey)
        );

    if ((args.stage ?? "files") === "files") {
      let rebuilds = 0;
      const rebuild = async (companyKey: string) => {
        await ctx.scheduler.runAfter(0, internal.ingestion.rebuildImportCompanyCounts, {
          sheetTab: args.sheetTab,
          companyKey,
          ...(args.rebuildPageSize === undefined ? {} : { pageSize: args.rebuildPageSize }),
        });
        rebuilds += 1;
      };
      if (args.afterKey === undefined && (await filesOf(NO_COMPANY_KEY).first())) {
        await rebuild(NO_COMPANY_KEY);
      }
      // Company keys are never "" (dashboardCompanyKey), so "" starts the walk.
      let last = args.afterKey ?? "";
      while (rebuilds < pageSize) {
        const next = await ctx.db
          .query("ingestionItems")
          .withIndex("by_sheetTab_and_companyKey", (q) =>
            q.eq("sheetTab", args.sheetTab).gt("companyKey", last)
          )
          .first();
        if (!next || next.companyKey === undefined) {
          await ctx.scheduler.runAfter(0, internal.ingestion.repairImportCompanyTab, {
            ...base,
            stage: "bands" as const,
          });
          return { rebuilds, removed: 0, done: false };
        }
        await rebuild(next.companyKey);
        last = next.companyKey;
      }
      await ctx.scheduler.runAfter(0, internal.ingestion.repairImportCompanyTab, {
        ...base,
        stage: "files" as const,
        afterKey: last,
      });
      return { rebuilds, removed: 0, done: false };
    }

    const page = await ctx.db
      .query("importCompanies")
      .withIndex("by_sheetTab_and_companyKey", (q) => q.eq("sheetTab", args.sheetTab))
      .paginate({ cursor: args.cursor ?? null, numItems: pageSize });
    let removed = 0;
    for (const band of page.page) {
      if (await filesOf(band.companyKey).first()) continue;
      await ctx.db.delete(band._id);
      removed += 1;
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.ingestion.repairImportCompanyTab, {
        ...base,
        stage: "bands" as const,
        cursor: page.continueCursor,
      });
    }
    return { rebuilds: 0, removed, done: page.isDone };
  },
});

// ─── Final PD progress (2026-11-17, docs/product-domain.md) ─────────────────
// "312 of 1,040 final PDs approved" on the Import page, and its breakdown by
// fiscal year and by writer. Both read the importFinalPdCounts rows, which
// insertItem and patchItem keep in step (convex/lib/importCompanyCounts.ts),
// so no query reads an import file. The staged count is the final PDs on
// To review and Approved so far; a deleted one is not counted.

/** Year rows read by the breakdown: far more fiscal years than the firm has. */
const FINAL_PD_YEARS_READ = 200;
/**
 * Writer rows the breakdown reads (each also reads its writer and member):
 * more writers than the firm has had. Past it, the breakdown says some
 * writers are not shown. The rebuild reads more, so it never leaves one behind.
 */
const FINAL_PD_WRITERS_READ = 500;

/**
 * The progress line: final PDs approved, and final PDs staged so far (To
 * review and Approved). Admin only (null otherwise). Reads one row.
 */
export const finalPdProgress = query({
  args: {},
  returns: v.union(v.null(), v.object({ approved: v.number(), staged: v.number() })),
  handler: async (ctx) => {
    if ((await adminOrNull(ctx)) === null) return null;
    const total = await finalPdCountRow(ctx, "total", FINAL_PD_TOTAL_KEY);
    const review = Math.max(0, total?.review ?? 0);
    const approved = Math.max(0, total?.approved ?? 0);
    return { approved, staged: review + approved };
  },
});

const finalPdBreakdownRowValidator = v.object({
  key: v.string(),
  approved: v.number(),
  staged: v.number(),
});

/**
 * The breakdown behind the progress line (2026-11-17). Years newest first,
 * then "none" (no fiscal year). Writers by how many final PDs are staged,
 * most first, each under the writer's label as it is now: a team member's
 * own writer and the past writer an Admin linked to them are one row, under
 * the member's name; a writer with no login says so (`noLogin`). Then the
 * two buckets that are not a writer yet: "none" (no writer yet) and
 * "unsorted" (a name with three or four initials groups, waiting for the
 * client). Admin only (null otherwise). Bounded: reads the counter rows and
 * each counted writer and its member.
 */
export const finalPdBreakdown = query({
  args: {},
  returns: v.union(
    v.null(),
    v.object({
      years: v.array(finalPdBreakdownRowValidator),
      writers: v.array(
        v.object({
          key: v.string(),
          label: v.string(),
          noLogin: v.boolean(),
          approved: v.number(),
          staged: v.number(),
        })
      ),
      noWriter: v.union(finalPdBreakdownRowValidator, v.null()),
      unsorted: v.union(finalPdBreakdownRowValidator, v.null()),
      // false when there were more year or writer rows than were read.
      complete: v.boolean(),
    })
  ),
  handler: async (ctx) => {
    if ((await adminOrNull(ctx)) === null) return null;
    const counted = (row: Doc<"importFinalPdCounts">) => {
      const approved = Math.max(0, row.approved);
      return { approved, staged: Math.max(0, row.review) + approved };
    };
    const yearRows = await ctx.db
      .query("importFinalPdCounts")
      .withIndex("by_kind_and_key", (q) => q.eq("kind", "year"))
      .take(FINAL_PD_YEARS_READ + 1);
    const writerRows = await ctx.db
      .query("importFinalPdCounts")
      .withIndex("by_kind_and_key", (q) => q.eq("kind", "writer"))
      .take(FINAL_PD_WRITERS_READ + 1);
    const complete = yearRows.length <= FINAL_PD_YEARS_READ && writerRows.length <= FINAL_PD_WRITERS_READ;

    const years = yearRows
      .slice(0, FINAL_PD_YEARS_READ)
      .map((row) => ({ key: row.key, ...counted(row) }))
      .filter((row) => row.staged > 0)
      .sort((a, b) => {
        if (a.key === NO_FISCAL_YEAR) return 1;
        if (b.key === NO_FISCAL_YEAR) return -1;
        return b.key.localeCompare(a.key);
      });

    let noWriter: { key: string; approved: number; staged: number } | null = null;
    let unsorted: { key: string; approved: number; staged: number } | null = null;
    const people = new Map<string, { key: string; label: string; noLogin: boolean; approved: number; staged: number; own: boolean }>();
    const users = new Map<Id<"users">, Doc<"users"> | null>();
    for (const row of writerRows.slice(0, FINAL_PD_WRITERS_READ)) {
      const counts = counted(row);
      if (counts.staged === 0) continue;
      if (row.key === NO_WRITER_KEY) {
        noWriter = { key: row.key, ...counts };
        continue;
      }
      if (row.key === UNSORTED_WRITER_KEY) {
        unsorted = { key: row.key, ...counts };
        continue;
      }
      const writer = await liveWriter(ctx, row.writerId);
      let user: Doc<"users"> | null = null;
      if (writer?.userId) {
        if (!users.has(writer.userId)) users.set(writer.userId, await ctx.db.get(writer.userId));
        user = users.get(writer.userId) ?? null;
      }
      // A writer removed since (nothing pointed at it) has no files left; a stale row shows as unknown.
      const label = writer ? writerLabelFor(writer, user) : "Unknown writer";
      const key = writer?.userId ? `user:${writer.userId}` : `writer:${row.key}`;
      // The member's own writer names the row when both are there.
      const own = writer !== null && writer.linkedAt === undefined;
      const seen = people.get(key);
      if (seen) {
        seen.approved += counts.approved;
        seen.staged += counts.staged;
        if (own && !seen.own) Object.assign(seen, { label, own, noLogin: !isLoginMember(user) });
      } else {
        // As the writer picker lists them: only a team member with a login
        // (isLoginMember) has one; a past writer, or one whose member has
        // left the team, says "No login".
        people.set(key, { key, label, noLogin: !(writer?.userId && isLoginMember(user)), ...counts, own });
      }
    }
    const writers = [...people.values()]
      .map(({ own: _own, ...row }) => row)
      .sort((a, b) => b.staged - a.staged || a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
    return { years, writers, noWriter, unsorted, complete };
  },
});

const FINAL_PD_REBUILD_DEFAULT_PAGE = 100;
const FINAL_PD_REBUILD_MAX_PAGE = 200;
const FINAL_PD_REBUILD_MAX_RESTARTS = 3;
/** After three restarts in a row, the rebuild waits this long and tries again... */
const FINAL_PD_REBUILD_WAIT_MS = 5 * 60 * 1000;
/** ...up to this many times (an hour), then logs an error and stops. */
const FINAL_PD_REBUILD_MAX_WAITS = 12;
/** Writer rows the rebuild reads to put right: well past the breakdown's cap. */
const FINAL_PD_REBUILD_WRITERS_READ = 4000;

const finalPdTallyValidator = v.object({
  key: v.string(),
  writerId: v.optional(v.id("pdWriters")),
  review: v.number(),
  approved: v.number(),
});
type FinalPdTally = Infer<typeof finalPdTallyValidator>;

/**
 * Owner-run repair, and the deploy step of 2026-11-17: rebuild the final PD
 * counts (importFinalPdCounts) from the files. Reads one page of import
 * files per run in creation order (an order no edit changes) and schedules
 * the next page with the running tallies; the last page writes every year
 * and writer row and the total, and deletes the rows no file needs, and
 * logs once that it wrote. If the counts changed while it paged (a final PD
 * was written meanwhile, or a file finished being read), it starts again,
 * up to three times, rather than write counts that may miss that file: the
 * first run makes sure the total row exists, and every later change raises
 * its revision. After three restarts in a row it waits five minutes and
 * starts over, up to twelve times, then logs an error and stops (written:
 * false). Safe to run again. Run it with the OneDrive sync, the uploader
 * and approvals paused and no file still being read, so it can finish.
 */
export const rebuildImportFinalPdCounts = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    progress: v.optional(
      v.object({
        years: v.array(finalPdTallyValidator),
        writers: v.array(finalPdTallyValidator),
        startedFrom: v.object({ id: v.id("importFinalPdCounts"), revision: v.number() }),
      })
    ),
    restarts: v.optional(v.number()),
    // How many times it has waited five minutes after three restarts.
    waits: v.optional(v.number()),
    pageSize: v.optional(v.number()),
  },
  returns: v.object({ scanned: v.number(), done: v.boolean(), written: v.boolean() }),
  handler: async (ctx, args) => {
    const requested = Number.isFinite(args.pageSize) ? Math.floor(args.pageSize!) : FINAL_PD_REBUILD_DEFAULT_PAGE;
    const pageSize = Math.min(Math.max(1, requested), FINAL_PD_REBUILD_MAX_PAGE);
    const restarts = args.restarts ?? 0;
    const waits = args.waits ?? 0;
    // Duplicate total rows are part of what it repairs, so it collapses them
    // first rather than read them with `.unique()`.
    const total = await collapseFinalPdTotalRows(ctx);
    const progress = args.progress ?? {
      years: [],
      writers: [],
      startedFrom: { id: total._id, revision: total.revision ?? 0 },
    };

    const years = new Map(progress.years.map((row) => [row.key, { ...row }]));
    const writers = new Map(progress.writers.map((row) => [row.key, { ...row }]));
    const tally = (map: Map<string, FinalPdTally>, key: string, tab: "review" | "approved", writerId?: Id<"pdWriters">) => {
      const row = map.get(key) ?? { key, ...(writerId ? { writerId } : {}), review: 0, approved: 0 };
      row[tab] += 1;
      map.set(key, row);
    };
    const page = await ctx.db.query("ingestionItems").paginate({ cursor: args.cursor ?? null, numItems: pageSize });
    for (const item of page.page) {
      const share = finalPdShareOf(item);
      if (!share) continue;
      tally(years, share.fiscalYear, share.tab);
      tally(writers, share.writerKey, share.tab, share.writerId);
    }
    const scanned = page.page.length;

    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.ingestion.rebuildImportFinalPdCounts, {
        cursor: page.continueCursor,
        progress: { years: [...years.values()], writers: [...writers.values()], startedFrom: progress.startedFrom },
        restarts,
        waits,
        pageSize,
      });
      return { scanned, done: false, written: false };
    }

    const started = progress.startedFrom;
    if (total._id !== started.id || (total.revision ?? 0) !== started.revision) {
      if (restarts < FINAL_PD_REBUILD_MAX_RESTARTS) {
        await ctx.scheduler.runAfter(0, internal.ingestion.rebuildImportFinalPdCounts, { restarts: restarts + 1, waits, pageSize });
        return { scanned, done: false, written: false };
      }
      if (waits < FINAL_PD_REBUILD_MAX_WAITS) {
        console.warn("rebuildImportFinalPdCounts: the counts kept changing; trying again in five minutes", { waits: waits + 1 });
        await ctx.scheduler.runAfter(FINAL_PD_REBUILD_WAIT_MS, internal.ingestion.rebuildImportFinalPdCounts, {
          waits: waits + 1,
          pageSize,
        });
        return { scanned, done: false, written: false };
      }
      console.error(
        "rebuildImportFinalPdCounts: the counts kept changing for an hour, so nothing was written. Pause the OneDrive sync, the uploader and approvals, wait until no file is being read, and run it again."
      );
      return { scanned, done: true, written: false };
    }

    const now = Date.now();
    const writeKind = async (kind: "year" | "writer", wanted: Map<string, FinalPdTally>, limit: number) => {
      const stored = await ctx.db
        .query("importFinalPdCounts")
        .withIndex("by_kind_and_key", (q) => q.eq("kind", kind))
        .take(limit);
      const kept = new Set<string>();
      for (const row of stored) {
        const want = wanted.get(row.key);
        // A row no file needs, or an extra row for a key a bad write left.
        if (!want || kept.has(row.key)) {
          await ctx.db.delete(row._id);
          continue;
        }
        kept.add(row.key);
        if (row.review !== want.review || row.approved !== want.approved || row.writerId !== want.writerId) {
          await ctx.db.patch(row._id, { review: want.review, approved: want.approved, writerId: want.writerId, updatedAt: now });
        }
      }
      for (const want of wanted.values()) {
        if (kept.has(want.key)) continue;
        await ctx.db.insert("importFinalPdCounts", { kind, ...want, updatedAt: now });
      }
    };
    await writeKind("year", years, FINAL_PD_YEARS_READ * 2);
    await writeKind("writer", writers, FINAL_PD_REBUILD_WRITERS_READ);
    // One total row; remove any extra a bad write left.
    const totals = await ctx.db
      .query("importFinalPdCounts")
      .withIndex("by_kind_and_key", (q) => q.eq("kind", "total"))
      .take(10);
    for (const extra of totals) if (extra._id !== total._id) await ctx.db.delete(extra._id);
    let review = 0;
    let approved = 0;
    for (const row of years.values()) {
      review += row.review;
      approved += row.approved;
    }
    await ctx.db.patch(total._id, { review, approved, revision: (total.revision ?? 0) + 1, updatedAt: now });
    console.log("rebuildImportFinalPdCounts: wrote the final PD counts", {
      review,
      approved,
      years: years.size,
      writers: writers.size,
      restarts,
      waits,
    });
    return { scanned, done: true, written: true };
  },
});

/** How long after a read its group's recheck waits, so reads finishing together share one. */
const PAIR_RECHECK_DELAY_MS = 30_000;
/** A waiting recheck this far past due is taken as lost and scheduled again. */
const PAIR_RECHECK_LOST_MS = 10 * 60_000;

/**
 * Schedules one recheck of each group a read touched (2026-12-10), unless
 * one is already waiting for it.
 */
async function schedulePairRecheck(ctx: MutationCtx, groupKeys: Iterable<string>) {
  const now = Date.now();
  const due: string[] = [];
  for (const groupKey of new Set(groupKeys)) {
    const waiting = await ctx.db
      .query("importPairRechecks")
      .withIndex("by_groupKey", (q) => q.eq("groupKey", groupKey))
      .first();
    if (waiting && waiting.dueAt > now - PAIR_RECHECK_LOST_MS) continue;
    if (waiting) await ctx.db.patch(waiting._id, { dueAt: now + PAIR_RECHECK_DELAY_MS });
    else await ctx.db.insert("importPairRechecks", { groupKey, dueAt: now + PAIR_RECHECK_DELAY_MS });
    due.push(groupKey);
  }
  if (due.length > 0) {
    await ctx.scheduler.runAfter(PAIR_RECHECK_DELAY_MS, internal.ingestion.recheckPairGroups, { groupKeys: due });
  }
}

/**
 * The recheck schedulePairRecheck waits for: clears each group's waiting
 * row, then recomputes it (two groups a run, like recomputePairs).
 */
export const recheckPairGroups = internalMutation({
  args: { groupKeys: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const keys = [...new Set(args.groupKeys)];
    for (const key of keys.slice(0, PAIR_GROUPS_PER_RUN)) {
      const waiting = await ctx.db
        .query("importPairRechecks")
        .withIndex("by_groupKey", (q) => q.eq("groupKey", key))
        .take(10);
      for (const row of waiting) await ctx.db.delete(row._id);
      await recomputePairGroup(ctx, key);
    }
    const rest = keys.slice(PAIR_GROUPS_PER_RUN);
    if (rest.length > 0) await ctx.scheduler.runAfter(0, internal.ingestion.recheckPairGroups, { groupKeys: rest });
    return null;
  },
});

/**
 * Recompute pairing for the given groups: the first two in this mutation,
 * then it schedules itself for the rest, so each run reads at most two groups.
 */
export const recomputePairs = internalMutation({
  args: { groupKeys: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const keys = [...new Set(args.groupKeys)];
    for (const key of keys.slice(0, PAIR_GROUPS_PER_RUN)) {
      await recomputePairGroup(ctx, key);
    }
    const rest = keys.slice(PAIR_GROUPS_PER_RUN);
    if (rest.length > 0) {
      await ctx.scheduler.runAfter(0, internal.ingestion.recomputePairs, { groupKeys: rest });
    }
    return null;
  },
});

export const updateSyncRun = internalMutation({
  args: {
    runId: v.id("oneDriveSyncRuns"),
    status: v.optional(v.union(v.literal("completed"), v.literal("failed"))),
    error: v.optional(v.string()),
    addDiscovered: v.optional(v.number()),
    addProcessed: v.optional(v.number()),
    addSkipped: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const run = await ctx.db.get(args.runId);
    if (!run) return null;
    await ctx.db.patch(args.runId, {
      ...(args.status ? { status: args.status, completedAt: Date.now() } : {}),
      ...(args.error ? { error: args.error.slice(0, 500) } : {}),
      discovered: run.discovered + (args.addDiscovered ?? 0),
      processed: run.processed + (args.addProcessed ?? 0),
      skipped: run.skipped + (args.addSkipped ?? 0),
      lastProgressAt: Date.now(),
    });
    return null;
  },
});
