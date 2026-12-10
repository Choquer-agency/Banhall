import { describe, expect, it } from "vitest";
import * as server from "../../../../convex/lib/ingestionClassify";
import { IMPORT_ACCEPT, IMPORT_EXTENSIONS, isImportType, LARGE_EXTENSIONS, LARGE_MAX_BYTES, maxBytesFor, SMALL_MAX_BYTES } from "./importFileRules";

/**
 * The page's file types and sizes copy the server's shared list
 * (convex/lib/ingestionClassify.ts, 2026-12-10 contract). This fails when
 * the two drift: change both together.
 */
describe("the Import file rules", () => {
  it("take in the same types as the server's shared list", () => {
    const serverList = (server as Record<string, unknown>).IMPORT_EXTENSIONS ?? server.INGEST_EXTENSIONS;
    expect([...(serverList as Set<string>)].sort()).toEqual([...IMPORT_EXTENSIONS].sort());
  });

  it("keep the 15 MB limit for other files, spreadsheets included, and 50 MB for PDFs only", () => {
    expect(server.MAX_FILE_BYTES).toBe(SMALL_MAX_BYTES);
    expect(SMALL_MAX_BYTES).toBe(15 * 1024 * 1024);
    expect(LARGE_MAX_BYTES).toBe(50 * 1024 * 1024);
    expect([...LARGE_EXTENSIONS]).toEqual(["pdf"]);
    expect(maxBytesFor("Scan.PDF")).toBe(LARGE_MAX_BYTES);
    // A big workbook is unzipped whole when it is read: spreadsheets stay at 15 MB.
    expect(maxBytesFor("Budget.xlsx")).toBe(SMALL_MAX_BYTES);
    expect(maxBytesFor("Halden Foods timesheet.csv")).toBe(SMALL_MAX_BYTES);
    expect(maxBytesFor("Ledger.xls")).toBe(SMALL_MAX_BYTES);
  });

  it("match the server's list of types that may use the larger limit", () => {
    const serverLarge = (server as Record<string, unknown>).LARGE_FILE_EXTENSIONS as Set<string>;
    expect([...serverLarge].sort()).toEqual([...LARGE_EXTENSIONS].sort());
    for (const name of ["Scan.pdf", "Budget.xlsx", "Ledger.xls", "Hours.csv", "PD.docx"]) {
      expect(server.maxFileBytesFor(name, "upload_url")).toBe(maxBytesFor(name));
    }
    expect(maxBytesFor("PD.docx")).toBe(SMALL_MAX_BYTES);
  });

  it("build the pickers' accept list from the same types", () => {
    expect(IMPORT_ACCEPT.split(",").sort()).toEqual([...IMPORT_EXTENSIONS].map((extension) => `.${extension}`).sort());
    expect(isImportType("Timesheet.csv")).toBe(true);
    expect(isImportType("photo.jpg")).toBe(false);
  });
});
