import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { extractDocxMetadata, unwrapTrackedMovesDocx } from "./docxMetadata";

async function makeDocx(files: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  return await zip.generateAsync({ type: "uint8array" });
}

describe("extractDocxMetadata", () => {
  it("extracts comment, tracked-change (content + formatting), and lastModifiedBy authors while ignoring template dc:creator and system names", async () => {
    const bytes = await makeDocx({
      "docProps/core.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties">
          <dc:creator>Template Creator</dc:creator>
          <cp:lastModifiedBy>Larry Rinaldo</cp:lastModifiedBy>
        </cp:coreProperties>`,
      "word/comments.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:comment w:id="1" w:author="Emily Connors"><w:p><w:r><w:t>Clarify uncertainty</w:t></w:r></w:p></w:comment>
          <w:comment w:id="2" w:author="Microsoft Office User"><w:p><w:r><w:t>Ignored</w:t></w:r></w:p></w:comment>
        </w:comments>`,
      "word/document.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p>
              <w:pPr><w:pPrChange w:id="1" w:author="Tracy Leong"/></w:pPr>
              <w:ins w:id="2" w:author="Orel Moisa"><w:r><w:rPr><w:rPrChange w:id="3" w:author="Orel Moisa"/></w:rPr><w:t>Added text</w:t></w:r></w:ins>
            </w:p>
          </w:body>
        </w:document>`,
    });

    const meta = await extractDocxMetadata(bytes);
    expect(meta.commentCount).toBe(2);
    // Counts w:pPrChange, w:ins, and w:rPrChange
    expect(meta.trackChangeCount).toBe(3);
    expect(meta.authorNames).toEqual(["Emily Connors", "Tracy Leong", "Orel Moisa", "Larry Rinaldo"]);
    expect(meta.authorNames).not.toContain("Template Creator");
    expect(meta.authorNames).not.toContain("Microsoft Office User");
    expect(meta.clientCandidates).toEqual([
      { name: "Emily Connors", source: "comments" },
      { name: "Tracy Leong", source: "track_changes" },
      { name: "Orel Moisa", source: "track_changes" },
    ]);
  });

  it("returns empty metadata on non-zip bytes without throwing", async () => {
    const meta = await extractDocxMetadata(new Uint8Array([1, 2, 3, 4]));
    expect(meta).toEqual({
      authorNames: [],
      clientCandidates: [],
      trackChangeCount: 0,
      commentCount: 0,
    });
  });
});

describe("unwrapTrackedMovesDocx", () => {
  it("keeps <w:moveTo> text, removes <w:moveFrom>, and handles self-closing <w:moveFrom/> without swallowing later text", async () => {
    const docXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:moveFrom w:id="1" w:author="Alex"/><w:r><w:t>Keep between moves.</w:t></w:r></w:p>
          <w:p><w:moveFromRangeStart w:id="2"/><w:moveFrom w:id="3" w:author="Alex"><w:r><w:t>Old location text.</w:t></w:r></w:moveFrom><w:moveFromRangeEnd w:id="2"/></w:p>
          <w:p><w:moveToRangeStart w:id="4"/><w:moveTo w:id="5" w:author="Alex"><w:r><w:t>Moved paragraph survives.</w:t></w:r></w:moveTo><w:moveToRangeEnd w:id="4"/></w:p>
        </w:body>
      </w:document>`;
    const bytes = await makeDocx({ "word/document.xml": docXml });
    const patched = await unwrapTrackedMovesDocx(bytes);
    const outZip = await JSZip.loadAsync(patched);
    const outXml = await outZip.file("word/document.xml")!.async("string");
    expect(outXml).toContain("Keep between moves.");
    expect(outXml).toContain("Moved paragraph survives.");
    expect(outXml).not.toContain("Old location text.");
    expect(outXml).not.toContain("<w:moveTo");
    expect(outXml).not.toContain("<w:moveFrom");
  });
});
