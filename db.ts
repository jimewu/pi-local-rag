import { existsSync, readFileSync, unlinkSync } from "node:fs";
import Database from "better-sqlite3";
import { load as loadVec } from "sqlite-vec";
import { getRagDir, dbFile, legacyIndexFile, ensureDir } from "./store.ts";
import * as repo from "./repository.ts";

export interface Chunk {
  id: string;
  file: string;
  content: string;
  lineStart: number;
  lineEnd: number;
  hash: string;
  indexed: string;
  tokens: number;
  parentId: string | null;
}

interface FileEntry {
  hash: string;
  chunks: number;
  indexed: string;
  size: number;
  embedded: boolean;
}

export interface IndexMeta {
  chunks: Chunk[];
  files: Record<string, FileEntry>;
  lastBuild: string;
  embeddingModel?: string;
}

export interface IndexStats {
  totalChunks: number;
  totalFiles: number;
  totalTokens: number;
  embeddedCount: number;
  lastBuild: string;
  embeddingModel: string;
}

export class RagDatabase {
  /**
   * One cached connection **per resolved store directory** (was a single
   * process-wide instance). A lone instance resolved the store once and froze
   * it: if the project store appeared later in the session, writes kept going
   * to the earlier store while `loadConfig()` (never cached) wrote config.json
   * to the new one. Keying by directory makes that impossible.
   */
  private static _instances = new Map<string, Database.Database>();
  private constructor() {}

  static get instance(): Database.Database {
    return RagDatabase.open();
  }

  static get isOpen(): boolean { return RagDatabase._instances.size > 0; }

  /** Close one store's connection, or all of them when `ragDir` is omitted. */
  static close(ragDir?: string): void {
    const dirs = ragDir ? [ragDir] : [...RagDatabase._instances.keys()];
    for (const d of dirs) {
      const db = RagDatabase._instances.get(d);
      if (!db) continue;
      RagDatabase._instances.delete(d);
      try {
        db.close();
      } catch (err) {
        process.stderr.write(`[rag] closeDb() failed: ${(err as Error).message}\n`);
      }
    }
  }

  /** Open (or reuse) the cached connection for `ragDir`. */
  static open(ragDir?: string): Database.Database {
    const dir = ragDir ?? getRagDir();
    const cached = RagDatabase._instances.get(dir);
    if (cached) return cached;
    const db = RagDatabase._connect(dir);
    RagDatabase._instances.set(dir, db);
    return db;
  }

  /** Actual connection setup — WAL, sqlite-vec, schema, legacy JSON migration. */
  private static _connect(dir: string): Database.Database {
    ensureDir(dir);
    const path = dbFile(dir);
    const db = new Database(path);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    loadVec(db);
    repo.initSchema(db);

    const legacyPath = legacyIndexFile(dir);
    if (existsSync(legacyPath)) {
      if (repo.countChunksTotal(db) === 0) {
        migrateFromJson(db, legacyPath);
      }
    }

    return db;
  }

  /**
   * A brand-new, **uncached** connection. Bypasses the per-directory cache — the
   * caller owns closing it.
   */
  static getFreshDbConn(ragDir?: string): Database.Database & Disposable {
    const dir = ragDir ?? getRagDir();
    const db = RagDatabase._connect(dir);
    return Object.assign(db, {
      [Symbol.dispose]: () => db.close(),
    });
  }
}

export const getDbConn   = (dir?: string) => RagDatabase.open(dir);
export const closeDbConn = (dir?: string) => { RagDatabase.close(dir); };

/**
 * Returns a brand-new, throwaway DB connection. **Bypasses the per-directory
 * cache** — the caller is responsible for closing it. Use `getDbConn(dir?)`
 * for normal access.
 */
export const getFreshDbConn = (dir?: string) => RagDatabase.getFreshDbConn(dir);

export function initSchema(db: Database.Database) {
  repo.initSchema(db);
}

function migrateFromJson(db: Database.Database, jsonPath: string): void {
  let data: IndexMeta;
  try {
    data = JSON.parse(readFileSync(jsonPath, "utf-8"));
  } catch { return; }

  if (!data.chunks || data.chunks.length === 0) {
    try { unlinkSync(jsonPath); } catch {}
    return;
  }

  const tx = db.transaction(() => {
    for (const c of data.chunks) {
      repo.insertChunk(db, {
        id: c.id, filePath: c.file, content: c.content,
        lineStart: c.lineStart, lineEnd: c.lineEnd,
        hash: c.hash, indexedAt: c.indexed, tokens: c.tokens,
      });
    }

    for (const [fp, info] of Object.entries(data.files || {})) {
      repo.replaceFile(db, fp, info.hash, info.chunks, info.indexed, info.size, info.embedded);
    }

    if (data.lastBuild) {
      repo.setMetadata(db, repo.MetadataKey.LastBuild, data.lastBuild);
    }
    if (data.embeddingModel) {
      repo.setMetadata(db, repo.MetadataKey.EmbeddingModel, data.embeddingModel);
    }
  });

  tx();
  try { unlinkSync(jsonPath); } catch {}
}

export function getIndexStats(db?: Database.Database): IndexStats {
  const dbConn = db ?? getDbConn();
  const { totalChunks, totalTokens } = repo.getChunkStats(dbConn);

  return {
    totalChunks: totalChunks,
    totalFiles: repo.countFiles(dbConn),
    totalTokens: totalTokens,
    embeddedCount: repo.getEmbeddedCount(dbConn),
    lastBuild: repo.getMetadata(dbConn, repo.MetadataKey.LastBuild) ?? "",
    embeddingModel: repo.getMetadata(dbConn, repo.MetadataKey.EmbeddingModel) ?? "",
  };
}

/** No-op shim — JSON-era callers (and tests) compile against this. SQLite
 *  writes are committed by indexFiles' transactions; there is no separate
 *  save step. Kept on the public surface to avoid breaking external imports. */
export function saveIndex(_index: IndexMeta) { /* writes are transactional in indexFiles */ }

export function loadIndex(): IndexMeta {
  const db = getDbConn();
  const chunks = repo.getAllChunks(db) as Chunk[];

  const filesRaw = repo.listFiles(db);
  const files: IndexMeta["files"] = {};
  for (const f of filesRaw) {
    files[f.path] = { hash: f.hash, chunks: f.chunks, indexed: f.indexed, size: f.size, embedded: !!f.embedded };
  }

  return {
    chunks, files,
    lastBuild: repo.getMetadata(db, repo.MetadataKey.LastBuild) ?? "",
    embeddingModel: repo.getMetadata(db, repo.MetadataKey.EmbeddingModel),
  };
}

export function getEmbeddedCount(): number {
  const db = getDbConn();
  return repo.getEmbeddedCount(db);
}

export function getIndexedFiles(): repo.FileRow[] {
  return repo.listFiles(getDbConn());
}
