// SQLite persistence. node:sqlite is built into Node 24, so no npm deps.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS downloads (
      id            TEXT PRIMARY KEY,
      url           TEXT NOT NULL,
      filename      TEXT NOT NULL,
      filepath      TEXT NOT NULL,
      total_bytes   INTEGER NOT NULL DEFAULT 0,
      downloaded    INTEGER NOT NULL DEFAULT 0,
      status        TEXT NOT NULL DEFAULT 'queued',
      parts         INTEGER NOT NULL DEFAULT 8,
      segments      TEXT NOT NULL DEFAULT '[]',
      error         TEXT,
      created_at    INTEGER NOT NULL,
      started_at    INTEGER,
      finished_at   INTEGER,
      referer       TEXT,
      content_type  TEXT,
      speed_bps     INTEGER NOT NULL DEFAULT 0,
      kind          TEXT NOT NULL DEFAULT 'http'
    );
    CREATE INDEX IF NOT EXISTS idx_downloads_status ON downloads(status);
  `);
  // Migration for databases created before `kind` existed.
  const cols = db.prepare('PRAGMA table_info(downloads)').all().map((c) => c.name);
  if (!cols.includes('kind')) {
    db.exec("ALTER TABLE downloads ADD COLUMN kind TEXT NOT NULL DEFAULT 'http'");
  }
  return db;
}

export function rowToDownload(r) {
  if (!r) return null;
  return {
    id: r.id,
    url: r.url,
    filename: r.filename,
    filepath: r.filepath,
    totalBytes: r.total_bytes,
    downloaded: r.downloaded,
    status: r.status,
    parts: r.parts,
    segments: JSON.parse(r.segments || '[]'),
    error: r.error || null,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    referer: r.referer || null,
    contentType: r.content_type || null,
    speedBps: r.speed_bps || 0,
    kind: r.kind || 'http',
  };
}
