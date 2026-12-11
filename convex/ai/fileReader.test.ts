/**
 * 2026-10-26 (Phase B2): the server reads a stored file the way the browser
 * does (src/lib/parseDocument.ts), through the same shared helpers. The
 * files here are built in the test: a PDF with a text layer on each page, a
 * workbook written with SheetJS, a Word file zipped by hand, emails.
 */
import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import JSZip from "jszip";
import { readFileOnServer, SERVER_READER_VERSION } from "./fileReader";
import { RICH_WORD_MARKDOWN, richWordFile, textPdf } from "./testFiles.fixture";
import { spreadsheetText } from "../../shared/spreadsheetText";
import { emlToText } from "../../shared/emailText";
import { writerNamesFromText } from "../../shared/writerNameFromText";
import { clientNamesFromSectionC } from "../../shared/pdSectionC";
import { MAX_CONTENT_CHARS } from "../../shared/documentContent";

/** A valid single-page PDF with multiple visual text lines at distinct Y baselines. */
function multilinePdf(lines: readonly string[]): Uint8Array {
  const escapePdf = (text: string) => text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const body = lines
    .map((line, idx) => `BT /F1 10 Tf 20 ${740 - idx * 14} Td (${escapePdf(line)}) Tj ET`)
    .join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** A Word file with one paragraph per line. */
async function docx(paragraphs: readonly string[]): Promise<Uint8Array> {
  return await docxBody(paragraphs.map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join(""));
}

/** A Word file whose body is this WordprocessingML. */
async function docxBody(body: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`
  );
  return await zip.generateAsync({ type: "uint8array" });
}

const EML = [
  "From: Dana Whitfield <dana@example.com>",
  "To: Priya Shah <priya@example.com>",
  "Subject: Seal trial results",
  "Date: Tue, 06 Oct 2026 14:00:00 +0000",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "The seal held at 4.2 bar in the third trial.",
].join("\r\n");

describe("reading a stored file on the server", () => {
  it("reads a PDF page by page, with where each page starts", async () => {
    const reading = await readFileOnServer(textPdf(["Trial one held at 4.2 bar.", "Trial two failed at 3.1 bar."]), "trials.pdf");
    expect(reading.fileType).toBe("pdf");
    expect(reading.reader).toBe(SERVER_READER_VERSION);
    expect(reading.pageCount).toBe(2);
    expect(reading.text).toContain("Trial one held at 4.2 bar.");
    expect(reading.text).toContain("Trial two failed at 3.1 bar.");
    expect(reading.pageOffsets).toHaveLength(2);
    expect(reading.text.slice(reading.pageOffsets![1]!)).toMatch(/^Trial two/);
    expect(reading.note).toBeUndefined();
  });

  it("preserves PDF line breaks so CRA Section C contacts are extracted from submitted PDFs", async () => {
    const pdf = multilinePdf([
      "Section C - Additional project information",
      "253 Employee directly involved in the project",
      "254 Name",
      "Dr. Samira Haddad, Ph.D.",
      "255 Other employee of the claimant",
      "256 Name Ben Mercer",
      "260 Names",
      "261 Qualifications/experience",
      "Klara Novak",
      "Principal Chemist, PhD",
      "265 Was any work performed outside Canada?",
      "No",
    ]);
    const reading = await readFileOnServer(pdf, "submitted-pd.pdf");
    expect(reading.text).toContain("\n");
    expect(clientNamesFromSectionC(reading.text)).toEqual([
      { name: "Samira Haddad", source: "section_c" },
      { name: "Ben Mercer", source: "section_c" },
      { name: "Klara Novak", source: "section_c" },
    ]);
  });

  it("says a PDF with no text layer needs OCR, and stops a slow PDF where the browser would", async () => {
    const empty = await readFileOnServer(textPdf([""]), "scan.pdf");
    expect(empty).toMatchObject({ text: "", pageCount: 1 });
    expect(empty.note).toMatch(/OCR/);
    // Out of time before the file opened: nothing read, as the browser.
    const slow = await readFileOnServer(textPdf(["Page one.", "Page two."]), "slow.pdf", { pdfTimeoutMs: 0 });
    expect(slow.text).toBe("");
  });

  it("reads Word, spreadsheets, CSV, text and Markdown as the browser does", async () => {
    expect((await readFileOnServer(await docx(["First paragraph.", "Second paragraph."]), "notes.docx")).text).toBe(
      "First paragraph.\n\nSecond paragraph."
    );
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Trial", "Bar"], [1, 4.2], [2, 3.1]]), "Trials");
    const xlsx = new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
    const sheet = await readFileOnServer(xlsx, "trials.xlsx");
    expect(sheet).toMatchObject({ fileType: "xlsx", text: spreadsheetText(xlsx) });
    expect(sheet.text).toBe("## Sheet: Trials\nTrial,Bar\n1,4.2\n2,3.1");
    expect((await readFileOnServer(new TextEncoder().encode("a,b\r\n1,2\r\n"), "data.csv")).text).toBe("a,b\n1,2");
    expect((await readFileOnServer(new TextEncoder().encode("Notes  \r\n\r\n\r\n\r\nMore"), "notes.txt")).text).toBe("Notes\n\nMore");
    expect((await readFileOnServer(new TextEncoder().encode("# Title\n\nBody"), "notes.md")).fileType).toBe("md");
  });

  it("says when the spreadsheet row cap left rows out, and only then (Greptile, PR #85)", async () => {
    const sheetOf = (rows: number) => {
      const book = XLSX.utils.book_new();
      const aoa = [["Trial", "Bar"], ...Array.from({ length: rows - 1 }, (_, i) => [i + 1, 4.2])];
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(aoa), "Trials");
      return new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
    };
    const cutBook = await readFileOnServer(sheetOf(12), "trials.xlsx", { spreadsheetMaxRows: 5 });
    expect(cutBook.rowsCut).toBe(true);
    expect(cutBook.text.split("\n")).toHaveLength(6);
    expect((await readFileOnServer(sheetOf(5), "trials.xlsx", { spreadsheetMaxRows: 5 })).rowsCut).toBeUndefined();
    expect((await readFileOnServer(sheetOf(12), "trials.xlsx")).rowsCut).toBeUndefined();

    const csv = (lines: number, tail = "") =>
      new TextEncoder().encode(Array.from({ length: lines }, (_, i) => `${i},4.2`).join("\n") + tail);
    const cutCsv = await readFileOnServer(csv(12), "hours.csv", { spreadsheetMaxRows: 5 });
    expect(cutCsv.rowsCut).toBe(true);
    expect(cutCsv.text.split("\n")).toHaveLength(5);
    expect((await readFileOnServer(csv(5), "hours.csv", { spreadsheetMaxRows: 5 })).rowsCut).toBeUndefined();
    // Blank lines after the last row are not rows left out.
    expect((await readFileOnServer(csv(5, "\n\n\n"), "hours.csv", { spreadsheetMaxRows: 5 })).rowsCut).toBeUndefined();
  });

  it("reads Word as Markdown: headings, bold, italic and tables (owner, 2026-10-26)", async () => {
    const bytes = await richWordFile();
    const reading = await readFileOnServer(bytes, "trials.docx");
    expect(reading).toMatchObject({ fileType: "docx", text: RICH_WORD_MARKDOWN, textFormat: "markdown" });
    // The OneDrive import keeps plain text for the Brain.
    const plain = await readFileOnServer(bytes, "trials.docx", { word: "plain" });
    expect(plain.textFormat).toBeUndefined();
    expect(plain.text).toContain("The seal held at 4.2 bar in trial 3, and 5 * 3 = 15.");
  });

  it("reads who wrote a PD from the import's plain Word text: a paragraph with a tab and a two-cell cover table (2026-11-16)", async () => {
    const paragraph = (runs: string) => `<w:p><w:r>${runs}</w:r></w:p>`;
    const cell = (text: string) => `<w:tc>${paragraph(`<w:t>${text}</w:t>`)}</w:tc>`;
    const bytes = await docxBody(
      paragraph("<w:t>Cold chain sensor drift</w:t>") +
        paragraph('<w:t xml:space="preserve">Written by Priya Nair</w:t><w:tab/><w:t>Date: 2025-03-31</w:t>') +
        `<w:tbl><w:tr>${cell("Prepared by:")}${cell("Dana Whitlock")}</w:tr><w:tr>${cell("Reviewed by:")}${cell("Sam Okafor")}</w:tr></w:tbl>` +
        paragraph("<w:t>Author</w:t>") +
        paragraph("<w:t>Date Written</w:t>")
    );
    // The same reading as the import's extraction (convex/ingestionSync.ts extractText).
    const reading = await readFileOnServer(bytes, "04 CedarlineSystems 2025-03-31 T1.DW Project4.docx", { word: "plain" });
    expect(reading.text).toContain("Written by Priya Nair\tDate: 2025-03-31\n\nPrepared by:\n\nDana Whitlock");
    expect(writerNamesFromText(reading.text)).toEqual(["Priya Nair", "Dana Whitlock"]);
  });

  it("reads an email and a mailbox with the shared email text", async () => {
    const eml = await readFileOnServer(new TextEncoder().encode(EML), "results.eml");
    expect(eml.text).toBe(await emlToText(EML));
    expect(eml.text).toContain("Subject: Seal trial results");
    expect(eml.text).toContain("The seal held at 4.2 bar in the third trial.");
    const mbox = await readFileOnServer(new TextEncoder().encode(`From x\n${EML}\nFrom y\n${EML.replace("third", "fourth")}`), "box.mbox");
    expect(mbox.text).toContain("third trial");
    expect(mbox.text).toContain("fourth trial");
  });

  it("never throws: pictures, old Word files, unknown types and damaged files come back empty with a note", async () => {
    for (const [name, note] of [
      ["photo.png", /OCR/],
      ["old.doc", /\.docx/],
      ["data.bin", /not read/],
      ["broken.docx", /could not be read/],
      ["broken.pdf", /could not be read|no text layer/],
    ] as const) {
      const reading = await readFileOnServer(new TextEncoder().encode("not really a file"), name);
      expect(reading.text, name).toBe("");
      expect(reading.note, name).toMatch(note);
    }
  });

  it("caps the text at the browser's limit", async () => {
    const long = "x".repeat(MAX_CONTENT_CHARS + 10);
    const reading = await readFileOnServer(new TextEncoder().encode(long), "long.txt");
    expect(reading.text.length).toBeGreaterThan(MAX_CONTENT_CHARS);
    expect(reading.text.startsWith("x".repeat(MAX_CONTENT_CHARS))).toBe(true);
    expect(reading.text.length).toBeLessThan(MAX_CONTENT_CHARS + 200);
  });
});
