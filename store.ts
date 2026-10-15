import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

// Legacy lens→rag rename target. Overridable via env for tests.
export const LEGACY_DIR = process.env.PI_RAG_LEGACY_DIR ?? join(homedir(), ".pi", "lens");

/** Global fallback store. Lazily evaluated so tests can override $HOME. */
/** Nearest directory containing `.git` (dir itself counts); falls back to `start`. */
function repoRootOf(start: string): string {
  let dir = start;
  while (true) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;   // no repo anywhere above → keep start
    dir = parent;
  }
}

/**
 * The historical home-dir store path. **No longer used as a fallback** — kept
 * only for (a) the one-shot `~/.pi/lens` → `~/.pi/rag` rename in `ensureDir`,
 * which still applies when someone works *in* `$HOME`, and (b) tests asserting
 * that nothing writes there.
 */
export const GLOBAL_RAG_DIR = () => join(homedir(), ".pi", "rag");

// CLI flag override — set once at startup via setRagDir(), wins over everything.
let _ragDirGetter: (() => string | undefined) | undefined;

export function setRagDirGetter(getter: () => string | undefined): void {
  _ragDirGetter = getter;
}

/**
 * Resolve the active RAG store directory — **always project-local**.
 *
 * 1. `--rag-dir` getter / `$PI_RAG_DIR` — explicit override (tests, scratch dirs).
 * 2. Walk upward from `startDir` (default `process.cwd()`) looking for an
 *    existing `.pi/rag/`, stopping before `homedir()` so a stray `~/.pi/rag`
 *    can never be picked up by walk-up.
 * 3. Otherwise **create** `${startDir}/.pi/rag/` and use it.
 *
 * There is deliberately **no global fallback**. The old fallback made the store
 * depend on *when* the first DB open happened in a session: a repo that had no
 * `.pi/rag` yet at startup bound the process-wide connection to `~/.pi/rag`,
 * while `loadConfig()`/`saveConfig()` (resolved per call) then wrote
 * `config.json` into the freshly created project store — config in one store,
 * data in the other. Repo-only resolution removes that whole failure mode:
 * the store is a function of the repo, not of call order.
 *
 * `createIfMissing` is kept for call-site compatibility and is now the default
 * behaviour (ignored).
 */
export function getRagDir(opts: { createIfMissing?: boolean; startDir?: string } = {}): string {
  // CLI flag takes highest priority
  // Check getter first — resolves lazily on first actual use
  const flagDir = _ragDirGetter?.();
  if (flagDir) { ensureDir(flagDir); return flagDir; }
  const override = process.env.PI_RAG_DIR;
  if (override) { ensureDir(override); return override; }
  const home = homedir();
  const start = opts.startDir ?? process.cwd();
  let dir = start;
  // Walk-up search, stopping before $HOME so a home-dir store is never picked
  // up implicitly for an unrelated repo living under $HOME.
  while (true) {
    if (dir === home) break;
    const candidate = join(dir, ".pi", "rag");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break; // reached filesystem root
    dir = parent;
  }
  // No store in scope → anchor one at the **repo root**: walk up to the nearest
  // `.git` (so running pi from a subdirectory does not scatter stores), else use
  // startDir itself. Callers that know their knowledge-base root pass `startDir`.
  const local = join(repoRootOf(start), ".pi", "rag");
  ensureDir(local);
  return local;
}

/** SQLite database file (post-migration). */
export function dbFile(ragDir: string): string { return join(ragDir, "rag.db"); }
/** Legacy JSON index, kept for the one-shot auto-migration in getFreshDbConn. */
export function legacyIndexFile(ragDir: string): string { return join(ragDir, "index.json"); }
/** @deprecated use dbFile/legacyIndexFile. Kept temporarily for callers that still reach for the JSON path. */
export function indexFile(ragDir: string): string { return join(ragDir, "index.json"); }
export function configFile(ragDir: string): string { return join(ragDir, "config.json"); }

export function ensureDir(ragDir: string) {
  if (existsSync(ragDir)) return;
  // Lens→rag migration only applies at the home-dir global store.
  if (ragDir === GLOBAL_RAG_DIR() && existsSync(LEGACY_DIR)) {
    try {
      renameSync(LEGACY_DIR, ragDir);
      return;
    } catch { /* fall through to mkdir */ }
  }
  mkdirSync(ragDir, { recursive: true });
}
