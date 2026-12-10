import { describe, expect, it } from "vitest";
import { canRetry, notTakenInText, skipReasonText, skipsCsv, skipSizeText } from "./importSkips";

describe("files not taken in", () => {
  it("say each reason plainly, with the server's or browser's own words after", () => {
    expect(skipReasonText({ reason: "file_type" })).toBe("Not a type Banhall reads");
    expect(skipReasonText({ reason: "refused", detail: "hash_mismatch" })).toBe("Refused by Banhall. The file changed while it was being sent.");
    expect(skipReasonText({ reason: "upload_failed", detail: "The upload took too long." })).toBe("Could not be sent. The upload took too long.");
    expect(skipReasonText({ reason: "unreadable" })).toContain("OneDrive");
    expect(skipReasonText({ reason: "excluded_folder" })).toBe("Its company folder was not ticked");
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
