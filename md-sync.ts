/**
 * Markdown-sync scanner (fork feature).
 *
 * The knowledge base only indexes markdown. Every non-md document (docx, pdf,
 * xlsx, csv, …) is first converted to markdown via the
 * convert-documents-to-markdown skill (anydoc / batch-ocr), which follows the
 * convention:
 *
 *   A/B.docx  →  A/B/B.md          (folder named after the source file)
 *                A/B/images/       (images referenced by the md, when OCR'd)
 *                A/B/B.docx.sha256 (sha256 of the ORIGINAL docx)
 *
 * This module decides which documents need conversion and which are stale, by
 * comparing the checksum recorded next to each converted md against the live
 * sha256 of the source document. Conversion itself is done by the agent with
 * the skill; this scanner only reports state.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createReadStream } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { isRagIgnored, ragStackForFile } from "./chunking.ts";

export type MdSyncState = "up_to_date" | "needs_convert" | "checksum_missing" | "sibling_rmd";

export type MdSyncReason = "ok" | "no_markdown" | "checksum_changed" | "checksum_missing" | "sibling_rmd";

export interface MdSyncStatus {
  /** Source document (non-md), absolute path. */
  file: string;
  /** Expected markdown conversion target.
   *  NOTE: for state "sibling_rmd" this points at the sibling .Rmd source
   *  (a read-only reference, NOT a conversion output). */
  targetMd: string;
  /** Expected checksum sidecar next to the converted md. */
  checksumFile: string;
  state: MdSyncState;
  reason: MdSyncReason;
}

export interface MdSyncReport {
  up_to_date: MdSyncStatus[];
  needs_convert: MdSyncStatus[];
  checksum_missing: MdSyncStatus[];
  /** Documents skipped because a same-stem .Rmd source sits next to them
   *  (R Markdown report project — the Rmd is the source, the binary is a
   *  knit output; no conversion needed, the Rmd is indexed as markdown). */
  sibling_rmd: MdSyncStatus[];
}

/** Word/PowerPoint extensions for which a same-stem `.Rmd` in the same
 *  directory marks the binary as a knit output of an R Markdown report
 *  (the .Rmd is the editable source). Such binaries are never flagged for
 *  conversion — the .Rmd itself is indexed as markdown. */
export const SIBLING_RMD_SOURCE_EXTS = new Set([".doc", ".docx", ".docm", ".ppt", ".pptx", ".pptm"]);

/** The same-stem `.Rmd`/`.rmd` sibling of `src` (e.g. `A/report.docx` →
 *  `A/report.Rmd`), or null. Extension match is case-insensitive (R
 *  convention is `.Rmd`; `.rmd` also occurs). A sibling that is itself
 *  excluded by `.ragignore` does NOT count — an ignored Rmd is not
 *  indexed, so the binary must not be skipped on its account (the
 *  invariant: a document is only skipped when its Rmd source is actually
 *  in the knowledge base). */
export function siblingRmdOf(src: string): string | null {
  const dir = dirname(src);
  const stem = basename(src, extname(src));
  for (const cand of [`${stem}.Rmd`, `${stem}.rmd`]) {
    const p = join(dir, cand);
    if (!existsSync(p)) continue;
    if (isRagIgnored(p, ragStackForFile(p), false)) continue;
    return p;
  }
  return null;
}

/** True when `src` (e.g. `A/report.docx`) has an indexable same-stem
 *  `.Rmd`/`.rmd` sibling `A/report.Rmd` (see siblingRmdOf). */
export function hasSiblingRmd(src: string): boolean {
  return siblingRmdOf(src) !== null;
}

/** How the converted markdown is laid out next to the source document. */
export type MdSyncStyle = "named-folder" | "legacy-ocr";

export interface MdTarget {
  folder: string;
  md: string;
  checksum: string;
  style: MdSyncStyle;
}

/** Where a document's converted md + checksum are expected to live (the
 *  convert-documents-to-markdown convention: A/B.docx → A/B/B.md). */
export function mdTargetFor(src: string): MdTarget {
  const dir = dirname(src);
  const stem = basename(src, extname(src));
  const folder = join(dir, stem);
  return {
    folder,
    md: join(folder, `${stem}.md`),
    checksum: join(folder, `${basename(src)}.sha256`),
    style: "named-folder",
  };
}

/** Legacy layout produced by the earlier OCR pipeline: the md sits directly
 *  inside a `<stem>_ocr/` folder next to a symlink of the source, i.e.
 *  A/<stem>_ocr/<stem>.md. Returns null when that layout is not present. */
export function legacyOcrTargetFor(src: string): MdTarget | null {
  const dir = dirname(src);
  const stem = basename(src, extname(src));
  const ocrDir = join(dir, `${stem}_ocr`);
  const md = join(ocrDir, `${stem}.md`);
  if (existsSync(md)) {
    return {
      folder: ocrDir,
      md,
      checksum: join(ocrDir, `${basename(src)}.sha256`),
      style: "legacy-ocr",
    };
  }
  return null;
}

/** Resolve which (if any) converted markdown exists for a source document:
 *  the plan's named-folder layout first, then the legacy `_ocr` layout. */
export function resolveMdTarget(src: string): MdTarget | null {
  const primary = mdTargetFor(src);
  if (existsSync(primary.md)) return primary;
  return legacyOcrTargetFor(src);
}

/** sha256 of a file's raw bytes (streamed, so multi-hundred-MB PDFs are fine). */
export async function sha256File(fp: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const rs = createReadStream(fp);
    rs.on("data", chunk => hash.update(chunk as Buffer));
    rs.on("end", () => resolve());
    rs.on("error", reject);
  });
  return hash.digest("hex");
}

/** Parse a checksum sidecar: first 64 hex chars of the first line (supports
 *  both bare hashes and `sha256sum`-style "<hash>  <file>" lines). */
export function readChecksumFile(fp: string): string | null {
  try {
    const line = readFileSync(fp, "utf-8").split("\n")[0]?.trim() ?? "";
    const m = line.match(/^([0-9a-f]{64})/i);
    return m ? m[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Scan a list of source documents for conversion state. Symlinked duplicates
 *  (the legacy `_ocr` folders symlink the source pdf) are collapsed by real
 *  path so each document is reported once. */
export async function scanMarkdownSync(files: string[]): Promise<MdSyncReport> {
  const report: MdSyncReport = { up_to_date: [], needs_convert: [], checksum_missing: [], sibling_rmd: [] };
  const seen = new Set<string>();
  for (const file of files) {
    let real = file;
    try {
      real = realpathSync(file);
    } catch {
      /* dangling symlink or missing file — still report it */
    }
    if (seen.has(real)) continue;
    seen.add(real);

    // R Markdown report project: a same-stem .Rmd next to a Word/PowerPoint
    // file means the binary is a knit output of the Rmd source — skip it
    // (never re-convert); the .Rmd is indexed as markdown directly.
    // siblingRmdOf declines the skip when the Rmd itself is .ragignore'd.
    if (SIBLING_RMD_SOURCE_EXTS.has(extname(file).toLowerCase())) {
      const sibling = siblingRmdOf(file);
      if (sibling) {
        report.sibling_rmd.push({
          file,
          targetMd: sibling,
          checksumFile: "",
          state: "sibling_rmd",
          reason: "sibling_rmd",
        });
        continue;
      }
    }

    const target = resolveMdTarget(file);
    const status: MdSyncStatus = {
      file,
      targetMd: target?.md ?? mdTargetFor(file).md,
      checksumFile: target?.checksum ?? mdTargetFor(file).checksum,
      state: "needs_convert",
      reason: "no_markdown",
    };
    if (!target) {
      status.state = "needs_convert";
      status.reason = "no_markdown";
    } else {
      const recorded = readChecksumFile(status.checksumFile);
      if (!recorded) {
        status.state = "checksum_missing";
        status.reason = "checksum_missing";
      } else if (recorded === (await sha256File(file))) {
        status.state = "up_to_date";
        status.reason = "ok";
      } else {
        status.state = "needs_convert";
        status.reason = "checksum_changed";
      }
    }
    if (status.state === "up_to_date") report.up_to_date.push(status);
    else if (status.state === "checksum_missing") report.checksum_missing.push(status);
    else report.needs_convert.push(status);
  }
  return report;
}
