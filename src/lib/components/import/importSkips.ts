/**
 * Files not taken in (2026-12-10, import at scale): one list per run of
 * every file the page left out, could not send, or the server refused, each
 * with its reason in plain words. The status line counts them ("12 files not
 * taken in. See which"), the list opens from there and from History, and it
 * downloads as a CSV. Pure: no Svelte, no Convex client.
 */
import type { Id } from "../../../../convex/_generated/dataModel";
import { UNREADABLE_REASON } from "$lib/uploads/originalUpload";
import type { ImportSkipReason } from "./importContract";
import { formatCount, plural } from "./importFormat";

/** One file not taken in, as the list shows it. */
export type SkipEntry = {
  path: string;
  size?: number;
  reason: ImportSkipReason;
  /** The server's or the browser's own words, when there are any. */
  detail?: string;
  /** A file in Deleted: Put back restores it. */
  itemId?: Id<"ingestionItems">;
};

/** Each reason in plain words. */
export const SKIP_REASON_TEXT: Record<ImportSkipReason, string> = {
  file_type: "Not a type Banhall reads",
  too_large: "Too large",
  empty: "Empty file",
  junk: "System or hidden file",
  unreadable: UNREADABLE_REASON,
  read_failed: UNREADABLE_REASON,
  upload_failed: "Could not be sent",
  refused: "Refused by Banhall",
  in_deleted: "In Deleted",
  excluded_folder: "Its company folder was not ticked",
};

/**
 * The codes stageImportFiles refuses a file with (convex/ingestion.ts
 * stageOne), in plain words; anything else is shown as it came.
 * "bytes_missing" (the stored copy went away between the check and
 * staging) is sent again once by itself, so a person sees it only when
 * that did not help.
 */
export const REFUSAL_TEXT: Record<string, string> = {
  missing: "The upload was lost before it could be stored.",
  not_this_batch: "The upload belonged to another run.",
  in_use: "The upload is already used by another file.",
  path: "Its folder path cannot be used.",
  junk: "It is a system or hidden file.",
  type: "Banhall does not read this type of file.",
  hash: "The file changed while it was being sent.",
  empty: "The file is empty.",
  size: "The file is too large.",
  path_taken: "Other files already use this path.",
  bytes_missing: "The stored copy of the file went missing.",
};

/** The reason a row shows: the reason, then the detail when it adds something. */
export function skipReasonText(entry: Pick<SkipEntry, "reason" | "detail">): string {
  const base = SKIP_REASON_TEXT[entry.reason];
  const detail = entry.detail?.trim();
  if (!detail || detail === base) return base;
  const words = REFUSAL_TEXT[detail] ?? detail;
  if (entry.reason === "unreadable" || entry.reason === "read_failed") return words;
  return `${base}. ${words.replace(/\.$/, "")}.`;
}

/** Whether "Try again" can help: the file could not be read or sent, or was refused. */
export function canRetry(reason: ImportSkipReason): boolean {
  return reason === "unreadable" || reason === "read_failed" || reason === "upload_failed" || reason === "refused";
}

/** "12 files not taken in." or null for none. */
export function notTakenInText(count: number): string | null {
  return count > 0 ? `${plural(count, "file")} not taken in.` : null;
}

/** A size in the list ("212 KB", "1.4 MB"). */
export function skipSizeText(size: number | undefined | null): string {
  if (size === undefined || size === null || !Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${formatCount(size)} B`;
  const kb = size / 1024;
  if (kb < 1024) return `${formatCount(Math.round(kb))} KB`;
  const mb = kb / 1024;
  return `${mb >= 10 ? formatCount(Math.round(mb)) : mb.toFixed(1)} MB`;
}

function csvCell(value: string): string {
  // Spreadsheets run a cell that starts with = + - @ as a formula.
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** The list as a CSV: path, file name, size in bytes, reason. */
export function skipsCsv(entries: readonly SkipEntry[]): string {
  const rows = [["Path", "File", "Size (bytes)", "Reason"]];
  for (const entry of entries) {
    rows.push([entry.path, entry.path.split("/").pop() ?? entry.path, entry.size === undefined ? "" : String(entry.size), skipReasonText(entry)]);
  }
  return `${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

/** Saves the list as "Files not taken in.csv". Browser only. */
export function downloadSkipsCsv(entries: readonly SkipEntry[], fileName = "Files not taken in.csv"): void {
  const blob = new Blob([`﻿${skipsCsv(entries)}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
