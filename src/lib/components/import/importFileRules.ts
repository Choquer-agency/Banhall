/**
 * Which files the Import page takes in, and how big each may be
 * (2026-12-10, the import-at-scale contract): Word, PDF, text and
 * transcripts, and now Excel and CSV as supporting files. Through upload
 * URLs a PDF or a spreadsheet may be up to 50 MB; any other type up to
 * 15 MB. The pickers' accept list, the drop filter and the size check all
 * read this one list. It copies the server's list in
 * convex/lib/ingestionClassify.ts; importFileRules.test.ts fails if they drift.
 */
import { extensionOf } from "../../../../convex/lib/ingestionClassify";

/** The file types Import takes in. */
export const IMPORT_EXTENSIONS: ReadonlySet<string> = new Set(["docx", "doc", "pdf", "txt", "vtt", "xlsx", "xls", "csv"]);

/** Types that may be up to the larger limit. */
export const LARGE_EXTENSIONS: ReadonlySet<string> = new Set(["pdf", "xlsx", "xls", "csv"]);

export const SMALL_MAX_BYTES = 15 * 1024 * 1024;
export const LARGE_MAX_BYTES = 50 * 1024 * 1024;

/** The most bytes a file of this name may have. */
export function maxBytesFor(name: string): number {
  return LARGE_EXTENSIONS.has(extensionOf(name)) ? LARGE_MAX_BYTES : SMALL_MAX_BYTES;
}

/** Whether Import takes in a file of this name. */
export function isImportType(name: string): boolean {
  return IMPORT_EXTENSIONS.has(extensionOf(name));
}

/** The file inputs' accept list (".docx,.doc,..."). */
export const IMPORT_ACCEPT = [...IMPORT_EXTENSIONS].map((extension) => `.${extension}`).join(",");

/** MIME types of the files Import takes in, for counting files while they are dragged. */
export const IMPORT_MIME_TYPES: ReadonlySet<string> = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/msword",
  "application/pdf",
  "text/plain",
  "text/vtt",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "text/csv",
]);

/** "50 MB for PDFs and spreadsheets, 15 MB for other files" in short: the limit a file broke. */
export function sizeLimitText(name: string): string {
  return LARGE_EXTENSIONS.has(extensionOf(name)) ? "50 MB" : "15 MB";
}
