/**
 * Auto-complete coverage tests: --auto fixes index gaps, writes checksums,
 * and converts documents via an injected command runner (no real npx/OCR).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";

vi.mock("@xenova/transformers", () => {
  const DIM = 384;
  return {
    pipeline: vi.fn().mockResolvedValue(vi.fn()),
    AutoTokenizer: {
      from_pretrained: vi.fn().mockResolvedValue(
        vi.fn().mockImplementation((texts: string | string[]) => {
          const batch = Array.isArray(texts) ? texts : [texts];
          return {
            input_ids: { dims: [batch.length, 1], data: new Float32Array(batch.length).fill(1) },
            attention_mask: { data: new Float32Array(batch.length).fill(1) },
          };
        })
      ),
    },
    AutoModel: {
      from_pretrained: vi.fn().mockResolvedValue(
        vi.fn().mockImplementation(async (inputs: any) => {
          const batch = inputs.input_ids?.dims?.[0] ?? 1;
          return { last_hidden_state: { dims: [batch, 1, DIM], data: new Float32Array(batch * DIM).fill(0.1) } };
        })
      ),
    },
    AutoModelForSequenceClassification: { from_pretrained: vi.fn() },
  };
});

import { autoCompleteCoverage, convertOneDocument } from "../extensions/index.ts";
import type { CmdRunner } from "../auto-fix.ts";
import { closeDbConn } from "../db.ts";
import { setRagDirGetter } from "../store.ts";
import { mdTargetFor, readChecksumFile } from "../extensions/index.ts";

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "rag-auto-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "a.md"), "# A\n\n內容段落");
  return root;
}

/** Fake runner that "converts" by writing the md + succeeds. */
function fakeAnydocRunner(fs: { root: string }): CmdRunner {
  return vi.fn().mockImplementation(async (cmd: string, args: string[]) => {
    if (cmd === "npx" || cmd === "anydoc") {
      const src = args.find(a => a.endsWith(".docx") || a.endsWith(".pdf") || a.endsWith(".csv"));
      const outIdx = args.indexOf("-o");
      const out = args[outIdx + 1];
      if (src && out) {
        mkdirSync(out.split("/").slice(0, -1).join("/"), { recursive: true });
        writeFileSync(out, `# converted from ${basename(src)}\n\n內容。`);
        return { ok: true, stderr: "" };
      }
    }
    return { ok: false, stderr: "anydoc: unsupported" };
  });
}

describe("convertOneDocument", () => {
  let root: string;
  beforeEach(() => { root = makeRepo(); });
  afterEach(() => { closeDbConn(); rmSync(root, { recursive: true, force: true }); });
  it("converts via anydoc and writes the checksum sidecar", async () => {
    const docx = join(root, "docs", "report.docx");
    writeFileSync(docx, "PK\x03\x04 stub");
    const r = await convertOneDocument(docx, { runner: fakeAnydocRunner({ root }) });
    expect(r.ok).toBe(true);
    expect(r.tool).toBe("anydoc");
    const t = mdTargetFor(docx);
    expect(existsSync(t.md)).toBe(true);
    expect(readChecksumFile(t.checksum)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("falls back to OCR CLI when anydoc reports OCR required", async () => {
    const pdf = join(root, "docs", "scan.pdf");
    writeFileSync(pdf, "%PDF scanned stub");
    const runner: CmdRunner = vi.fn().mockImplementation(async (cmd: string, args: string[]) => {
      if (cmd === "npx") return { ok: false, stderr: "anydoc: unsupported input: Scanned, OCR is required" };
      if (cmd === "/fake/ocr") {
        const src = args[args.length - 1];
        const t = mdTargetFor(src);
        mkdirSync(t.folder, { recursive: true });
        writeFileSync(t.md, `# OCR 產出\n`);
        return { ok: true, stderr: "1/1 succeeded" };
      }
      return { ok: false, stderr: "?" };
    });
    const r = await convertOneDocument(pdf, { runner, ocrCli: "/fake/ocr", ocrApi: "http://x" });
    expect(r.ok).toBe(true);
    expect(r.tool).toBe("ocr");
    expect(runner).toHaveBeenCalledWith("/fake/ocr", ["--api", "http://x", pdf]);
    const t = mdTargetFor(pdf);
    expect(existsSync(t.md)).toBe(true);
  });

  it("reports skipped-OCR when no OCR CLI is configured", async () => {
    const pdf = join(root, "docs", "scan.pdf");
    writeFileSync(pdf, "%PDF scanned stub");
    const runner: CmdRunner = vi.fn().mockResolvedValue({ ok: false, stderr: "OCR is required" });
    const r = await convertOneDocument(pdf, { runner });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("RAG_OCR_CLI");
  });
});

describe("autoCompleteCoverage", () => {
  let root: string;
  beforeEach(() => {
    root = makeRepo();
    // Pin the RAG store inside the scratch repo so autoCompleteCoverage's
    // internal getDbConn() never falls back to the real ~/.pi/rag global
    // store (test isolation).
    setRagDirGetter(() => root);
  });
  afterEach(() => {
    closeDbConn();
    setRagDirGetter(() => undefined);
    rmSync(root, { recursive: true, force: true });
  });

  it("indexes missing markdown and writes missing checksums", async () => {
    const docx = join(root, "docs", "r.docx");
    writeFileSync(docx, "PK stub");
    const stem = docx.replace(/\.docx$/, "");
    mkdirSync(stem, { recursive: true });
    writeFileSync(join(stem, "r.md"), "# R\n\n已轉檔。");

    const outcome = await autoCompleteCoverage(root, {
      runner: fakeAnydocRunner({ root }),
    });
    // missing md got indexed
    expect(outcome.actions.indexed.length).toBeGreaterThan(0);
    // docx has md but no sidecar → checksum written
    expect(outcome.actions.checksummed).toContain(docx);
    expect(outcome.after.markdown.missing.length).toBe(0);
  });

  it("converts documents and reaches complete", async () => {
    const docx = join(root, "docs", "new.docx");
    writeFileSync(docx, "PK\x03\x04 new doc");
    const outcome = await autoCompleteCoverage(root, {
      runner: fakeAnydocRunner({ root }),
    });
    expect(outcome.actions.converted.length).toBe(1);
    expect(outcome.actions.converted[0].tool).toBe("anydoc");
    expect(outcome.after.verdict).toBe("complete");
  });

  it("never converts a docx that has a sibling .Rmd (the Rmd is the source)", async () => {
    const docx = join(root, "docs", "report.docx");
    writeFileSync(docx, "PK\x03\x04 new doc");
    writeFileSync(join(root, "docs", "report.Rmd"), "# R source");
    const runner: CmdRunner = vi.fn().mockResolvedValue({ ok: true, stderr: "" });
    const outcome = await autoCompleteCoverage(root, { runner });
    // sibling rule → the docx is not in needs_convert → no conversion run
    expect(outcome.actions.converted.length).toBe(0);
    expect(runner).not.toHaveBeenCalled();
    expect(outcome.after.documents.sibling_rmd).toBe(1);
    expect(outcome.after.documents.needs_convert).toBe(0);
    // the Rmd itself was indexed as markdown
    expect(outcome.after.markdown.missing.length).toBe(0);
  });

  it("streams progress updates via the onProgress callback", async () => {
    const docx = join(root, "docs", "r.docx");
    writeFileSync(docx, "PK stub");
    const stem = docx.replace(/\.docx$/, "");
    mkdirSync(stem, { recursive: true });
    writeFileSync(join(stem, "r.md"), "# R\n\n已轉檔。");

    const msgs: string[] = [];
    await autoCompleteCoverage(root, { runner: fakeAnydocRunner({ root }) }, (m) => msgs.push(m));
    expect(msgs.length).toBeGreaterThan(0);
    // Progress covers at least one of the long-running phases (checksum,
    // conversion, indexing, embedding).
    expect(msgs.some(m => /^(checksum|convert|indexing|embedding)/.test(m))).toBe(true);
  });

  it("anchors the store under the repo root even when cwd has no store", async () => {
    // Regression: when .pi/rag is missing, auto-complete must create it at
    // the repo root (root/.pi/rag) — never the global ~/.pi/rag store, and
    // never under process.cwd() when the caller passes a different root.
    const savedCwd = process.cwd();
    const savedHome = process.env.HOME;
    const cwd = mkdtempSync(join(tmpdir(), "rag-cwd-"));
    // 用假 HOME，斷言才不會被「這台機器曾經有 ~/.pi/rag」污染（舊版這條是僥倖通過的）
    const fakeHome = mkdtempSync(join(tmpdir(), "rag-home-"));
    try {
      process.env.HOME = fakeHome;
      process.chdir(cwd);
      setRagDirGetter(() => undefined); // let the startDir anchor take effect
      const outcome = await autoCompleteCoverage(root, { runner: fakeAnydocRunner({ root }) });
      expect(outcome.after.verdict).toBe("complete");
      expect(existsSync(join(root, ".pi", "rag", "rag.db"))).toBe(true);
      // Nothing was created under the unrelated cwd.
      expect(existsSync(join(cwd, ".pi", "rag"))).toBe(false);
      // And the real global store was not touched.
      const { GLOBAL_RAG_DIR } = await import("../store.ts");
      expect(existsSync(join(GLOBAL_RAG_DIR(), "rag.db"))).toBe(false);
    } finally {
      process.chdir(savedCwd);
      if (savedHome !== undefined) process.env.HOME = savedHome; else delete process.env.HOME;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
