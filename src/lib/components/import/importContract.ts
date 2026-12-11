/**
 * The Import page's side of the import-at-scale contract (2026-12-10): the
 * shapes of the new and changed Convex functions in convex/ingestion.ts,
 * written while the server work was in its own branch. The function
 * references now come straight from the generated api; the small mirrored
 * types stay as the page's own names for those shapes.
 */
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import type { ImportCategory } from "../../../../shared/importSheetRules";

export type { ImportCategory };

/** What the page knows about a pick that the path may not say (the admin chose it). */
export type ImportContext = { companyName?: string; fiscalYearLabel?: string; category?: ImportCategory };

/** Why a file was not taken in. */
export type ImportSkipReason =
  | "file_type"
  | "too_large"
  | "empty"
  | "junk"
  | "unreadable"
  | "upload_failed"
  | "refused"
  | "in_deleted"
  | "excluded_folder"
  | "read_failed";

export type FilesHereState = "here" | "bytes_known" | "new" | "in_deleted";
export type FilesHereRow = { path: string; state: FilesHereState; itemId?: Id<"ingestionItems"> };

export type StageFile = {
  path: string;
  name: string;
  size: number;
  lastModifiedAt: number;
  hash: string;
  storageId?: Id<"_storage">;
  context?: ImportContext;
};
export type StageOutcome = "staged" | "already_here" | "in_deleted" | "refused";
export type StageRow = { path: string; outcome: StageOutcome; reason?: string; itemId?: Id<"ingestionItems"> };

export type SkipRecord = { path: string; size?: number; reason: ImportSkipReason; detail?: string };

/** One row of `importSkips`. */
export type ImportSkipRow = {
  _id?: string;
  path: string;
  name: string;
  extension: string;
  size?: number | null;
  reason: ImportSkipReason;
  detail?: string | null;
  batchId: Id<"importBatches">;
  createdAt: number;
  itemId?: Id<"ingestionItems"> | null;
};

/** Limits the server enforces per call. */
export const FILES_HERE_MAX = 500;
export const UPLOAD_URLS_MAX = 25;
export const STAGE_FILES_MAX = 50;
export const SKIPS_MAX = 200;

// The server functions, typed by the generated api (the server work is merged).
export const importFilesHereRef = api.ingestion.importFilesHere;
export const generateImportUploadUrlsRef = api.ingestion.generateImportUploadUrls;
export const stageImportFilesRef = api.ingestion.stageImportFiles;
export const recordImportSkipsRef = api.ingestion.recordImportSkips;
export const importSkipsRef = api.ingestion.importSkips;

/**
 * The extra field a History row and an activity batch carry once the server
 * keeps `importBatches.skipped`: files not taken in. Absent before the merge.
 */
// contract: importHistory and importActivity rows gain `skipped`.
export function skippedOf(row: object): number {
  const value = (row as { skipped?: unknown }).skipped;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
