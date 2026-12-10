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

  it("keep the 15 MB limit for other files, and 50 MB for PDFs and spreadsheets", () => {
    expect(server.MAX_FILE_BYTES).toBe(SMALL_MAX_BYTES);
    expect(SMALL_MAX_BYTES).toBe(15 * 1024 * 1024);
    expect(LARGE_MAX_BYTES).toBe(50 * 1024 * 1024);
    expect([...LARGE_EXTENSIONS].sort()).toEqual(["csv", "pdf", "xls", "xlsx"]);
    expect(maxBytesFor("Scan.PDF")).toBe(LARGE_MAX_BYTES);
    expect(maxBytesFor("Budget.xlsx")).toBe(LARGE_MAX_BYTES);
    expect(maxBytesFor("PD.docx")).toBe(SMALL_MAX_BYTES);
  });

  it("build the pickers' accept list from the same types", () => {
    expect(IMPORT_ACCEPT.split(",").sort()).toEqual([...IMPORT_EXTENSIONS].map((extension) => `.${extension}`).sort());
    expect(isImportType("Timesheet.csv")).toBe(true);
    expect(isImportType("photo.jpg")).toBe(false);
  });
});
