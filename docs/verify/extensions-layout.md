# VERIFY: extensions-layout

tier: **red**

```json
{
  "tier": "red",
  "range": "main..HEAD",
  "reasons": [
    "red: 依賴宣告變更 ['package.json']",
    "red: 命中硬性異常 A5"
  ],
  "anomalies": [
    {
      "id": "A5",
      "level": "hard",
      "name": "幻覺依賴（import 了但依賴宣告裡沒有）",
      "detail": [
        {
          "file": "extensions/index.ts",
          "import": "@sinclair/typebox",
          "declared_in": "package.json"
        }
      ]
    }
  ],
  "measured": [
    "A1 斷言刪除/弱化",
    "A2 永真斷言",
    "A3 skip/xfail",
    "A5 幻覺依賴",
    "A6 範圍擴張",
    "A7 public 符號刪除",
    "A10 配置敏感 key",
    "路徑級事實（敏感/測試/依賴清單/僅文件）",
    "need/spec/verify 證據是否存在"
  ],
  "not_measured": [
    "語意正確性（這是不是業務要的那個數）",
    "需求有效性（need 本身是否反映現實）",
    "安全審查（注入／越權的語意判斷）",
    "效能與資源耗盡",
    "無障礙與相容性",
    "測試是否「足夠」——只測跡象，不測充分性",
    "flaky test（sleep／隨機種子／網路／時間依賴）——靜態分析漏報 >30%，刻意不做",
    "跨 commit 的整體意圖（逐 commit 獨立 triage，合併效果由人判斷）"
  ],
  "evidence": {
    "need": null,
    "vibe": null,
    "spec": null,
    "verify": null,
    "reviews": []
  },
  "facts": {
    "touched": [
      "__tests__/auto-fix.test.ts",
      "__tests__/commands.test.ts",
      "__tests__/coverage.test.ts",
      "__tests__/embedding.test.ts",
      "__tests__/index.test.ts",
      "__tests__/md-sync.test.ts",
      "__tests__/metadata.test.ts",
      "__tests__/parent-child.test.ts",
      "extensions/index.ts",
      "package.json"
    ],
    "sensitive_paths": [],
    "test_files": [
      "__tests__/auto-fix.test.ts",
      "__tests__/commands.test.ts",
      "__tests__/coverage.test.ts",
      "__tests__/embedding.test.ts",
      "__tests__/index.test.ts",
      "__tests__/md-sync.test.ts",
      "__tests__/metadata.test.ts",
      "__tests__/parent-child.test.ts"
    ],
    "dep_manifests": [
      "package.json"
    ],
    "doc_only": false
  },
  "provisional": true
}
```

## Orchestrator evidence (2026-12-01)

Goal: the extension entry must live in the conventional `extensions/` dir, so a
broken `package.json` manifest no longer drops the `rag_*` tools.

| check | command | result |
|---|---|---|
| baseline / after probe | `node /tmp/pirepro/probe-lite.mjs /tmp <dir>` | **identical** (28 tools / 21 skills; 5 `rag_*`), `extErrors=[]` |
| falsifier | copy + `rm package.json` + probe | **5 `rag_*` tools still load** |
| typecheck | `npm run typecheck` | clean (tsconfig includes `extensions/index.ts`) |
| tests | `npm test` (vitest) | 182 passed / 7 failed / 189 — **identical on unmodified `main`** (same file + test names), i.e. pre-existing |
| packaging | `npm pack --dry-run` | ships `extensions/index.ts` |
| dead refs | grep `"\./index\.ts"` / `"\.\./index\.ts"` | none |

Known open item (pre-existing, NOT introduced here): `package.json` `files` still
omits `repository.ts`, `metadata.ts`, `md-sync.ts`, `coverage.ts`, `auto-fix.ts`,
which `extensions/index.ts` imports — a published tarball would fail to load. Same
omission exists on `main`.

## Independent review (clean-context subagent, report kept verbatim)

## 2. pi-local-rag

### A. Requirement landed — PASS

```
$ ls extensions            -> index.ts (53.8 kB)
$ test -f extensions/index.ts -> EXISTS
$ test -f index.ts            -> none
$ test -d skills              -> N/A (this package ships no skills/ dir; base
                                 snapshot's 21 skills come from the global agent dir)
```
Manifest: `main`, `exports["."]`, `files[0]`, `pi.extensions` all →
`./extensions/index.ts` (`package.json:6,11,14,78`), and the file exists.

### B. Behaviour unchanged — PASS

```
tools +[]  tools -[]  skills +[]  skills -[]
identical_tools: True  identical_skills: True   (28 tools / 21 skills)
extErrors []  extWarnings []
```
The move is mechanical: the renamed module's diff is exactly 35 `./X.ts` →
`../X.ts` import/export specifier edits (35+/35-, line count and module set
unchanged), and the repo's pre-existing formatting quirk
`import type { CoverageReport } from "./coverage.ts";import { Type } from ...`
is preserved verbatim (line 43) rather than opportunistically reformatted. Good.

### C. No scope expansion — PASS

```
M __tests__/{auto-fix,commands,coverage,embedding,index,md-sync,metadata,parent-child}.test.ts
R096 index.ts -> extensions/index.ts
M package.json
```
34 test import occurrences repointed (`2+1+2+1+24+2+1+1 = 34`, matches the
commit message), all `../*.ts` library imports left alone. No `docs/`, no
`cli.ts`, no `bin/rag` change; `git diff main...HEAD -- docs` empty.

`exports["."]` judgement — **reasonable/necessary**, not gratuitous:
- `exports["."]` previously resolved to `./index.ts`, which no longer exists; a
  stale map is a hard `ERR_PACKAGE_PATH_NOT_EXPORTED`/file-not-found for any
  `import ... from "pi-local-rag"` consumer, i.e. it is the same one-line
  consequence as `main`.
- Independent check that the tarball keeps working:
  `npm pack --dry-run` → `npm notice 53.8kB extensions/index.ts` is present
  (commit ba5bcdd's claim verified), and the entry's `../constants.ts`,
  `../store.ts`, ... siblings are still shipped at repo root as before.
- `main` and `exports["."]` are now consistent; nothing in the repo consumes the
  package by name (no self-import), so the change is purely defensive — fine.

Pre-existing (NOT caused by this diff, and explicitly declared out of scope in
commit ba5bcdd) — see H4.

### D. Test evidence — PASS (pre-existing failures independently reproduced)

```
main checkout /srv/git/pi/pi-local-rag (unmodified):
  Test Files  3 failed | 8 passed (11)
  Tests       7 failed | 182 passed (189)

worktree /srv/git/pi-wt/pi-local-rag-extlayout:
  Test Files  3 failed | 8 passed (11)
  Tests       7 failed | 182 passed (189)
```
Not just the numbers — the failure *identities* match line for line
(`diff` of the sorted `FAIL`/`×` lines → IDENTICAL, 14 lines each), e.g.
`getRagDir ... anchors at the nearest .git root`, `OCR end-to-end ...`,
`rerank > is disabled via env`, `autoCompleteCoverage > anchors the store ...`.
So "182/7 pre-existing" is verified, not assumed.

Typecheck: `npx tsc --noEmit` clean in **both**; and it is not a hollow pass —
`tsconfig.json` `include: ["./**/*.ts", ...]` and `tsc --listFilesOnly` lists
`extensions/index.ts`, so the moved entry really is type-checked.

### E. Falsifier — PASS

```
$ rsync -a --exclude node_modules ... /tmp/rev-local-rag/ ; rm package.json
$ ln -sfn /srv/git/pi/pi-local-rag/node_modules /tmp/rev-local-rag/node_modules
$ cd /tmp && node probe-lite.mjs /tmp /tmp/rev-local-rag
  28 tools (package tools: rag_coverage, rag_index, rag_md_sync, rag_query,
  rag_status = 5), 21 skills, extErrors []
  own extPath: extensions/index.ts (only)
```

**VERDICT: pi-local-rag = accept**

---

## Cross-cutting findings

- **H2 (all four, doc accuracy).** Any statement of the form "the manifest list
  keeps X unloaded" is valid only when the manifest parses. Relevant to
  hyperloom (`0442e4a`, `README.md:84-86`, revise) and pi-it (note only).
- **H3 (all four worktrees, dirty tree).** Each worktree carries an uncommitted
  `docs/verify/extensions-layout.md` (`?? docs/` in local-rag, `?? docs/verify/`
  in the other three, plus hyperloom's `docs/verify/` dir). The verification
  record therefore lives only on this disk, not in the branch — `git clean -fdx`
  or a fresh worktree loses it. Not part of the reviewed diff (correctly untracked
  at review time), but it must be committed before hand-off if it is meant to be
  evidence. Also `pi-local-rag-extlayout` shows `?? node_modules` (a symlink to
  the main checkout — expect `.gitignore` coverage; it is not ignored there).
- **H4 (local-rag, pre-existing, explicitly out of scope).** `files`
  (`package.json:13-30`) ships `extensions/index.ts` but **not** the five root
  modules that entry imports — `repository.ts`, `metadata.ts`, `md-sync.ts`,
  `coverage.ts`, `auto-fix.ts` — verified against `npm pack --dry-run` output
  (only chunking/cli/config/constants/db/embed/indexing/search/store + entry).
  A published tarball's entry would therefore fail to resolve; identical on
  `main` (the same omission existed when the entry was `index.ts`). Commit
  ba5bcdd declares this, so it is not a scope violation — but it is a live
  packaging bug that the "ship the entry file" commit only half-fixes.
- **H5 (delivery).** None of the four branches is pushed:
  `git rev-parse --abbrev-ref @{u}` → "no upstream configured" for all four, and
  `git ls-remote --heads <every remote> feat/extensions-layout` returns nothing
  (clinical-study has two remotes, `origin` + `afba`; both empty). Per the
  standing rule (commit **and** push to all remotes) delivery is incomplete —
  irrelevant to A–E, but the work is currently single-copy.
- **H6 (minor, local-rag).** `vitest.config.ts:7` comment still says "importing
  index.ts"; `package.json:49` "index" is a keyword, not a path. Cosmetic only.
- **H7 (minor, hyperloom, pre-existing).** `README.md:214` "loads the extension
  (7 tools + 3 skills)" while the package registers 10 tools (unchanged by this
  diff; line shifted 212→214 because the diff inserted 2 comment lines).

## Overall verdict

```
VERDICT: pi-clinical-study    = accept
VERDICT: pi-local-rag         = accept
VERDICT: pi-my-hyperloom      = revise   (README.md:84-86 + 0442e4a wording only)
VERDICT: pi-it                = accept   (note: H2 wording scope applies)
TOTAL: 3 accept / 1 revise — the mechanical refactor itself is correct in all
four; the single revise item is a documentation sentence that, if believed,
invites deleting pi.extensions and thereby silently loading a machine-specific
model provider.
```

---

## GAPS

1. **Checked but undecidable by me — providers vs tools.** `probe-lite.mjs`
   (the sanctioned instrument) reports `tools`/`skills`/`extErrors` only, so a
   model-provider-only extension is unmeterable with it. I worked around it with
   my own `extPaths` probe, but that probe's `models` array came back `[]` for
   both runs (I could not confirm whether `services.modelRegistry.getAll()` is the
   right accessor in this pi build, or whether the provider simply registers no
   enumerable model in this configuration). Therefore: "the fallback loads
   `extensions/jbackend-vllm/index.ts`" is proven (path list), "and that changes
   the model list the user sees" is **not** proven by measurement — it is an
   inference from reading that file's header ("registered as a pi model
   provider"). Extra input needed: a probe that dumps the effective provider/model
   registry (or a doc pointer to the correct accessor) run under
   `pi -e` for the two states.
2. **clinical `docs/verify/**` stale `.pi/extensions` paths.** The brief forbids
   editing them, so I accepted their staleness. I could not decide whether the
   repo's conventions require a *superseding* note (e.g. a new
   `docs/verify/extensions-layout.md`, currently untracked) to be committed
   alongside, which would resolve the contradiction without falsifying history.
   Needs an upper-level decision on evidence-file provenance rules.
3. **`pi-it` and `bench-llm`.** I measured that `extensions/bench-llm/index.ts`
   is loaded in the manifest-less fallback (+`benchmark_llm`), but I could not
   decide whether bench-llm is *supposed* to be unreachable in every path or only
   in the manifest path — the repo's own docs say only "pi cannot see any
   extension without install" (`README.md:356`). Needs owner intent; if "never
   loaded" is the intent, `bench-llm` must move out of the convention dir, same
   as the hyperloom suggestion.
4. **Not run (bound/time).** I did not execute `make verify-full` (python corpus
   gate over the fused ISO 11980 corpus) — only the fast tier plus `make test`
   and `make test-e2e`. I did not run local-rag's `test:coverage`, the
   `SKIP_EMBEDDING_TESTS`-gated suites with the real bge-m3 model, or
   `npm pack` + install-from-tarball end-to-end (only `--dry-run`). I did not
   execute any herdr/TUI session, so "tools visible in a real interactive
   session" is untested — every behavioural claim here comes from the
   DefaultResourceLoader code path, not from a live session.
5. **Not checked (volume).** I reviewed the moved module bodies only
   structurally (rename similarity 96–100 %, line-count/module-set identity) and
   did not read the 594-line hyperloom entry or the 53 kB local-rag entry line by
   line for behaviour changes hidden in the rename — the `-M` diffs showed only
   path/level edits, which is my evidence, not a full reading. I also did not
   audit the four repos' other branches, settings files (`~/.pi/...`) or the
   globally installed extension set for indirect dependence on the old paths.
6. **Untested claim inherited from the brief.** The rule "manifest with *any*
   `pi.*` field suppresses convention scanning" is taken as given (it matches
   every observation here, incl. hyperloom having no `pi.skills` yet loading no
   `skills/` in the manifest path). If that rule changes upstream, H1/H2 change
   shape — worth re-checking when pi is upgraded.
