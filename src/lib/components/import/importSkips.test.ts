import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canRetry, notTakenInText, REFUSAL_TEXT, skipReasonText, skipsCsv, skipSizeText } from "./importSkips";

describe("files not taken in", () => {
  it("say each reason plainly, with the server's or browser's own words after", () => {
    expect(skipReasonText({ reason: "file_type" })).toBe("Not a type Banhall reads");
    expect(skipReasonText({ reason: "refused", detail: "hash" })).toBe("Refused by Banhall. The file changed while it was being sent.");
    expect(skipReasonText({ reason: "refused", detail: "size" })).toBe("Refused by Banhall. The file is too large.");
    expect(skipReasonText({ reason: "refused", detail: "something new" })).toBe("Refused by Banhall. something new.");
    expect(skipReasonText({ reason: "upload_failed", detail: "The upload took too long." })).toBe("Could not be sent. The upload took too long.");
    expect(skipReasonText({ reason: "unreadable" })).toContain("OneDrive");
    expect(skipReasonText({ reason: "excluded_folder" })).toBe("Its company folder was not ticked");
  });

  it("have plain words for every code the server refuses a file with, and only those", () => {
    // convex/ingestion.ts stageOne: refused("...") and refuse("..."). Fails when the two drift.
    const server = readFileSync(fileURLToPath(new URL("../../../../convex/ingestion.ts", import.meta.url)), "utf8");
    const serverCodes = [...new Set([...server.matchAll(/\brefused?\("([a-z_]+)"\)/g)].map((match) => match[1]!))];
    expect(serverCodes).toEqual(expect.arrayContaining(["missing", "not_this_batch", "in_use", "path", "junk", "type", "hash", "empty", "size", "path_taken", "bytes_missing"]));
    expect(Object.keys(REFUSAL_TEXT).sort()).toEqual([...serverCodes].sort());
    for (const code of serverCodes) {
      expect(REFUSAL_TEXT[code], code).toBeDefined();
      const text = skipReasonText({ reason: "refused", detail: code });
      expect(text, code).toBe(`Refused by Banhall. ${REFUSAL_TEXT[code]}`);
      expect(text, code).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it("offer Try again only where sending again can help", () => {
    expect(canRetry("upload_failed")).toBe(true);
    expect(canRetry("refused")).toBe(true);
    expect(canRetry("unreadable")).toBe(true);
    expect(canRetry("file_type")).toBe(false);
    expect(canRetry("in_deleted")).toBe(false);
  });

  it("count and size them, and download them as a CSV a spreadsheet cannot run", () => {
    expect(notTakenInText(0)).toBeNull();
    expect(notTakenInText(12)).toBe("12 files not taken in.");
    expect(skipSizeText(212 * 1024)).toBe("212 KB");
    expect(skipSizeText(undefined)).toBe("");
    const csv = skipsCsv([
      { path: "Halden Foods/2025 - Jun 30/=SUM(A1).pdf", size: 10, reason: "upload_failed" },
      { path: "Northgate Labs/notes, draft.png", reason: "file_type" },
    ]);
    expect(csv.split("\r\n")[0]).toBe("Path,File,Size (bytes),Reason");
    expect(csv).toContain(",'=SUM(A1).pdf,10,Could not be sent");
    expect(csv).toContain('"Northgate Labs/notes, draft.png","notes, draft.png",,Not a type Banhall reads');
  });
});
