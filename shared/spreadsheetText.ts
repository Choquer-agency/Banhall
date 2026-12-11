import * as XLSX from "xlsx";
import { capContent, MAX_CONTENT_CHARS } from "./documentContent";

/** What spreadsheetText reports while it works (the browser's worker passes it on). */
export type SpreadsheetTextProgress =
  | { kind: "reading" }
  | { kind: "converting"; sheet: number; total: number };

/**
 * A workbook as text: each sheet with rows as CSV, under "## Sheet: <name>".
 * Shared by the browser's worker and the server's reader (2026-10-26).
 * Keep the original sheet-level stopping rule: normalize only after joining.
 */
export function spreadsheetText(
  buffer: ArrayBuffer | Uint8Array,
  onProgress?: (progress: SpreadsheetTextProgress) => void,
  /** Rows read from each sheet (2026-12-10, the Import's big spreadsheets); all when absent. */
  maxRows?: number
): string {
  return spreadsheetRead(buffer, onProgress, maxRows).text;
}

/**
 * spreadsheetText, and whether the row cap left rows of a sheet out
 * (2026-12-11), so a cut workbook is never stored as if it were whole.
 */
export function spreadsheetRead(
  buffer: ArrayBuffer | Uint8Array,
  onProgress?: (progress: SpreadsheetTextProgress) => void,
  maxRows?: number
): { text: string; rowsCut: boolean } {
  onProgress?.({ kind: "reading" });
  const workbook = XLSX.read(buffer, { type: "array", ...(maxRows ? { sheetRows: maxRows } : {}) });
  const parts: string[] = [];
  let length = 0;
  let rowsCut = false;
  for (const [index, sheetName] of workbook.SheetNames.entries()) {
    onProgress?.({ kind: "converting", sheet: index + 1, total: workbook.SheetNames.length });
    const sheet = workbook.Sheets[sheetName];
    // With sheetRows, SheetJS keeps the sheet's whole range in "!fullref".
    if (maxRows && sheet?.["!fullref"] && sheet["!ref"]) {
      const full = XLSX.utils.decode_range(sheet["!fullref"]);
      const read = XLSX.utils.decode_range(sheet["!ref"]);
      if (full.e.r > read.e.r) rowsCut = true;
    }
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false }).trim();
    if (!csv) continue;
    const part = `## Sheet: ${sheetName}\n${csv}`;
    length += part.length + (parts.length ? 2 : 0);
    parts.push(part);
    if (length > MAX_CONTENT_CHARS) break;
  }
  return { text: capContent(parts.join("\n\n")), rowsCut };
}
