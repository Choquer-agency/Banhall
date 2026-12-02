/**
 * Extracts validated person names and review counts from OOXML (.docx) metadata
 * without AI, and unwraps tracked moves (<w:moveTo> / <w:moveFrom>) that
 * mammoth v1.12.0 otherwise silently drops.
 *
 * Uses `jszip` (already in package.json) so it runs in both Node Convex actions
 * and browser previews.
 *
 * Important: `docProps/core.xml` `<dc:creator>` is intentionally NOT returned
 * as a writer/client name because Word templates preserve the original template
 * author across every copied PD. Only `cp:lastModifiedBy`, `word/comments.xml`
 * `w:author`, and `word/document.xml` tracked change `w:author` attributes are
 * read.
 */
import JSZip from "jszip";
import {
  DOCX_COMMENT_OPEN_TAG,
  DOCX_TRACK_CHANGE_OPEN_TAG,
  unwrapTrackedMovesXml,
} from "../../shared/docxRevisions";
import { parseSectionCPersonName, type DocumentClientName } from "../../shared/pdSectionC";

export type DocxReviewMetadata = {
  /** Validated person names from comments, track changes, and cp:lastModifiedBy (for writer/reviewer initials matching). */
  authorNames: string[];
  /** Validated person names tagged with source ("comments" | "track_changes") for client initials matching & Brain PII scrubbing. */
  clientCandidates: DocumentClientName[];
  /** Number of tracked change elements (content + formatting/property revisions) in word/document.xml. */
  trackChangeCount: number;
  /** Number of <w:comment> nodes in word/comments.xml. */
  commentCount: number;
};

const SYSTEM_AUTHOR_WORDS = new Set([
  "user",
  "admin",
  "administrator",
  "owner",
  "author",
  "microsoft",
  "windows",
  "lenovo",
  "dell",
  "hp",
  "apple",
  "macbook",
  "office",
  "word",
  "banhall",
  "default",
  "guest",
  "test",
]);

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function cleanAuthorPersonName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const decoded = decodeXmlEntities(raw).replace(/\s+/g, " ").trim();
  if (!decoded || decoded.includes("@")) return null;
  const parsed = parseSectionCPersonName(decoded);
  if (!parsed) return null;
  const words = parsed.toLowerCase().split(/\s+/);
  if (words.some((w) => SYSTEM_AUTHOR_WORDS.has(w))) return null;
  return parsed;
}

/**
 * Inspects a `.docx` archive for comment/track-change counts and validated author
 * names. Never throws on malformed or non-zip bytes (returns empty metadata).
 */
export async function extractDocxMetadata(bytes: Uint8Array | ArrayBuffer): Promise<DocxReviewMetadata> {
  const empty: DocxReviewMetadata = {
    authorNames: [],
    clientCandidates: [],
    trackChangeCount: 0,
    commentCount: 0,
  };
  try {
    const zip = await JSZip.loadAsync(bytes);
    const authorSeen = new Map<string, string>();
    const clientSeen = new Map<string, DocumentClientName>();

    const recordAuthor = (raw: string | null | undefined, clientSource?: "comments" | "track_changes") => {
      const name = cleanAuthorPersonName(raw);
      if (!name) return;
      const key = name.toLowerCase();
      if (!authorSeen.has(key)) authorSeen.set(key, name);
      if (clientSource && !clientSeen.has(key)) {
        clientSeen.set(key, { name, source: clientSource });
      }
    };

    let commentCount = 0;
    const commentsEntry = zip.file("word/comments.xml");
    if (commentsEntry) {
      const cxml = await commentsEntry.async("string");
      for (const m of cxml.matchAll(DOCX_COMMENT_OPEN_TAG)) {
        commentCount += 1;
        const author = /\bw:author="([^"]+)"/.exec(m[0])?.[1];
        recordAuthor(author, "comments");
      }
    }

    let trackChangeCount = 0;
    const docEntry = zip.file("word/document.xml");
    if (docEntry) {
      const docXml = await docEntry.async("string");
      for (const m of docXml.matchAll(DOCX_TRACK_CHANGE_OPEN_TAG)) {
        trackChangeCount += 1;
        const author = /\bw:author="([^"]+)"/.exec(m[0])?.[1];
        recordAuthor(author, "track_changes");
      }
    }

    const coreEntry = zip.file("docProps/core.xml");
    if (coreEntry) {
      const coreXml = await coreEntry.async("string");
      const lastModifiedBy = /<cp:lastModifiedBy[^>]*>([^<]*)<\/cp:lastModifiedBy>/i.exec(coreXml)?.[1];
      recordAuthor(lastModifiedBy);
    }

    return {
      authorNames: [...authorSeen.values()],
      clientCandidates: [...clientSeen.values()],
      trackChangeCount,
      commentCount,
    };
  } catch {
    return empty;
  }
}

/**
 * Unwraps `<w:moveTo>` (keeping moved-in text) and strips `<w:moveFrom>` (removing
 * moved-out text) in `word/document.xml` so `mammoth` v1.12.0 matches Word's
 * accepted-changes view instead of silently deleting tracked-moved paragraphs.
 * Returns the original bytes untouched when no tracked moves are present.
 */
export async function unwrapTrackedMovesDocx(bytes: Uint8Array): Promise<Uint8Array> {
  try {
    const zip = await JSZip.loadAsync(bytes);
    const docEntry = zip.file("word/document.xml");
    if (!docEntry) return bytes;
    const xml = await docEntry.async("string");
    const patched = unwrapTrackedMovesXml(xml);
    if (patched === xml) return bytes;
    zip.file("word/document.xml", patched);
    return await zip.generateAsync({ type: "uint8array" });
  } catch {
    return bytes;
  }
}
