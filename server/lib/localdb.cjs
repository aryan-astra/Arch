'use strict'

/**
 * Local-first persistence (node:sqlite, no new dependencies).
 *
 * Used for community, resources, analytics, reputation events and admin
 * audit when no cloud database is linked. Schema mirrors the Supabase
 * canonical migration in shape (subset for local scope); the cloud remains
 * the system of record once linked.
 *
 * Path: ARCH_DB_PATH env or data/arch.local.db (gitignored). Pass ':memory:'
 * for tests.
 */

const SCHEMA_VERSION = 1

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS community_submissions (
  id TEXT PRIMARY KEY, account_email TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '{}',
  kind TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT 'visible',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS community_corrections (
  id TEXT PRIMARY KEY, submission_id TEXT NOT NULL, account_email TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS submission_votes (
  submission_id TEXT NOT NULL, account_email TEXT NOT NULL, value INTEGER NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY (submission_id, account_email)
);
CREATE TABLE IF NOT EXISTS resources (
  id TEXT PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, year TEXT NOT NULL, unit TEXT NOT NULL,
  subject TEXT NOT NULL, course_code TEXT, exam_type TEXT, uploader_email TEXT,
  canonical_filename TEXT NOT NULL, storage TEXT NOT NULL DEFAULT 'local',
  moderation_state TEXT NOT NULL DEFAULT 'pending', access_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS resource_ratings (
  resource_id TEXT NOT NULL, account_email TEXT NOT NULL, rating INTEGER NOT NULL,
  report TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
  PRIMARY KEY (resource_id, account_email)
);
CREATE TABLE IF NOT EXISTS resource_blobs (
  resource_id TEXT PRIMARY KEY, bytes BLOB NOT NULL, size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reputation_events (
  id TEXT PRIMARY KEY, account_email TEXT NOT NULL, kind TEXT NOT NULL,
  outcome TEXT, weight REAL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS analytics_events (
  id TEXT PRIMARY KEY, account_email TEXT, name TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS analytics_name_time_idx ON analytics_events(name, created_at);
CREATE TABLE IF NOT EXISTS admin_actions (
  id TEXT PRIMARY KEY, actor_email TEXT, action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '{}', reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notification_events (
  id TEXT PRIMARY KEY, account_email TEXT NOT NULL, endpoint TEXT,
  kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'generated',
  payload TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
`

function openDb(dbPath) {
  const { DatabaseSync } = require('node:sqlite')
  const fs = require('fs')
  const path = require('path')
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  db.exec(SCHEMA)
  const row = db.prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1').get()
  if (!row) {
    db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)').run(
      SCHEMA_VERSION, new Date().toISOString(),
    )
  }
  return db
}

module.exports = { openDb, SCHEMA_VERSION }
