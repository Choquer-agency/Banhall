import { describe, expect, it } from "vitest";
import {
  firstPageAspect,
  firstSheetTable,
  previewKind,
  readEmail,
  renderPdfPages,
  sanitizeWordHtml,
  wordToSafeHtml,
} from "./previewRenderers";
import { richWordFile, textPdf } from "../../../../../convex/ai/testFiles.fixture";

/**
 * The Files preview's readers of a company file's original (2026-11-04),
 * in a real browser: PDF pages drawn by pdf.js with its bundled worker, a
 * Word file as HTML with only plain formatting kept, a spreadsheet's first
 * sheet, and an email's headers and body. Every name and line is made up.
 */
function buffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

describe("previewKind", () => {
  it("reads the kind from the file type, the name and the type", () => {
    expect(previewKind({ fileName: "a.pdf", fileType: "pdf", mimeType: null })).toBe("pdf");
    expect(previewKind({ fileName: "a.docx", fileType: "docx", mimeType: null })).toBe("word");
    expect(previewKind({ fileName: "a.xlsx", fileType: "xlsx", mimeType: null })).toBe("sheet");
    expect(previewKind({ fileName: "a.msg", fileType: "msg", mimeType: null })).toBe("email");
    expect(previewKind({ fileName: "a.eml", fileType: "eml", mimeType: null })).toBe("email");
    expect(previewKind({ fileName: "a.png", fileType: "image", mimeType: "image/png" })).toBe("image");
    expect(previewKind({ fileName: "Website: example.com", fileType: "txt", mimeType: null })).toBe("text");
  });
});

describe("Word files", () => {
  it("keep headings, emphasis, lists, tables and web links, and lose scripts, images, styles and handlers", () => {
    const html = sanitizeWordHtml(
      '<h1 style="color:red" onclick="alert(1)">Plan</h1><p>The seal <strong>held</strong><img src="x" onerror="alert(2)"></p>' +
        '<script>alert(3)</script><a href="javascript:alert(4)">bad</a><a href="https://example.com">good</a>' +
        '<table><tr><td colspan="2" class="x">cell</td></tr></table><custom-tag>kept text</custom-tag><iframe src="https://evil.test"></iframe>'
    );
    const host = document.createElement("div");
    host.innerHTML = html;
    expect(host.querySelector("h1")?.textContent).toBe("Plan");
    expect(host.querySelector("h1")?.attributes.length).toBe(0);
    expect(host.querySelector("strong")?.textContent).toBe("held");
    expect(host.querySelector("img, script, iframe, custom-tag")).toBeNull();
    expect(html).not.toMatch(/alert|onerror|onclick|style=|class=/);
    const links = [...host.querySelectorAll("a")];
    expect(links[0]!.hasAttribute("href")).toBe(false);
    expect(links[1]!.getAttribute("href")).toBe("https://example.com");
    expect(links[1]!.getAttribute("rel")).toBe("noopener noreferrer");
    expect(host.querySelector("td")?.getAttribute("colspan")).toBe("2");
    expect(host.textContent).toContain("kept text");
  });

  it("reads a real Word file into safe HTML", async () => {
    const html = await wordToSafeHtml(buffer(await richWordFile()));
    expect(html).toContain("<h1>Seal trials</h1>");
    expect(html).toContain("<strong>held</strong>");
    expect(html).toContain("<table>");
  });
});

describe("spreadsheets", () => {
  it("show the first sheet's rows as text cells", async () => {
    const XLSX = await import("xlsx");
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["Week", "Hours"], ["1", 38], ["2", 41.5]]), "Time logs");
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["Other"]]), "Second");
    const bytes = XLSX.write(workbook, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    const sheet = await firstSheetTable(bytes);
    expect(sheet.sheetName).toBe("Time logs");
    expect(sheet.rows).toEqual([["Week", "Hours"], ["1", "38"], ["2", "41.5"]]);
    expect(sheet.moreRows).toBe(false);
  });
});

describe("emails", () => {
  it("show an .eml file's sender, recipients, date, subject and body", async () => {
    const raw = [
      "From: Marc Teo <marc@cedarline.example>",
      "To: Dana Whitlock <dana@cedarline.example>",
      "Subject: Re: frost sensor test plan",
      "Date: Tue, 9 Sep 2025 16:12:00 +0000",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Dana,",
      "",
      "Agreed on running the sensor in both test rooms.",
    ].join("\r\n");
    const email = await readEmail(buffer(new TextEncoder().encode(raw)), "plan.eml");
    expect(email.subject).toBe("Re: frost sensor test plan");
    expect(email.from).toBe("Marc Teo <marc@cedarline.example>");
    expect(email.to).toBe("Dana Whitlock <dana@cedarline.example>");
    expect(email.date).toContain("2025");
    expect(email.body).toBe("Dana,\n\nAgreed on running the sensor in both test rooms.");
  });
});

describe("PDFs", () => {
  it("draw each page with pdf.js's bundled worker", async () => {
    const host = document.createElement("div");
    host.style.width = "33.75rem";
    document.body.append(host);
    const result = await renderPdfPages(buffer(textPdf(["Trial one held.", "Trial two failed."])), host);
    expect(result).toEqual({ pageCount: 2, drawn: 2 });
    const pages = host.querySelectorAll("canvas[data-pdf-page]");
    expect(pages).toHaveLength(2);
    expect((pages[0] as HTMLCanvasElement).width).toBeGreaterThan(0);
    host.remove();
  });

  it("with a signal, draw pages near the view and free every canvas when it aborts (2026-12-10)", async () => {
    const host = document.createElement("div");
    host.style.width = "33.75rem";
    document.body.append(host);
    const controller = new AbortController();
    const result = await renderPdfPages(buffer(textPdf(["Trial one held.", "Trial two failed."])), host, () => true, controller.signal);
    expect(result).toEqual({ pageCount: 2, drawn: 2 });
    const pages = [...host.querySelectorAll<HTMLCanvasElement>("canvas[data-pdf-page]")];
    expect(pages).toHaveLength(2);
    await expect.poll(() => pages[0]!.hasAttribute("data-pdf-drawn"), { timeout: 5_000 }).toBe(true);
    expect(pages[0]!.width).toBeGreaterThan(0);
    controller.abort();
    expect(host.querySelectorAll("canvas")).toHaveLength(0);
    expect(pages.every((canvas) => canvas.width === 0 && canvas.height === 0)).toBe(true);
    host.remove();
  });
  it("close the document when its first page cannot be read, so the worker does not stay behind", async () => {
    let destroyed = 0;
    const broken = {
      getPage: () => Promise.reject(new Error("Invalid page request.")),
      destroy: () => {
        destroyed += 1;
        return Promise.resolve();
      },
    } as unknown as Parameters<typeof firstPageAspect>[0];
    await expect(firstPageAspect(broken)).rejects.toThrow("Invalid page request.");
    expect(destroyed).toBe(1);
    // A readable first page leaves the document open.
    const fine = {
      getPage: () => Promise.resolve({ getViewport: () => ({ width: 612, height: 792 }) }),
      destroy: () => {
        destroyed += 1;
        return Promise.resolve();
      },
    } as unknown as Parameters<typeof firstPageAspect>[0];
    expect(await firstPageAspect(fine)).toBeCloseTo(612 / 792);
    expect(destroyed).toBe(1);
  });
});

describe("Import originalPreview DOCX tracked moves", () => {
  it("renders moved-in <w:moveTo> paragraphs and omits <w:moveFrom> in browser HTML preview", async () => {
    const JSZip = (await import("jszip")).default;
    const { renderDocxPreview } = await import("../../import/originalPreview");
    const zip = new JSZip();
    zip.file(
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      </Types>`
    );
    zip.file(
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`
    );
    zip.file(
      "word/document.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:moveFrom w:id="1" w:author="Alex"><w:r><w:t>Moved out text</w:t></w:r></w:moveFrom></w:p>
          <w:p><w:moveTo w:id="2" w:author="Alex"><w:r><w:t>Moved in paragraph survives</w:t></w:r></w:moveTo></w:p>
        </w:body>
      </w:document>`
    );
    const buf = await zip.generateAsync({ type: "arraybuffer" });
    const html = await renderDocxPreview(buf);
    expect(html).toContain("Moved in paragraph survives");
    expect(html).not.toContain("Moved out text");
  });
});
