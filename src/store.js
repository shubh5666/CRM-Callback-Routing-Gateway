import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import seed from '../fixtures/candidate.json' with { type: 'json' };

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  return db;
}

export function initialize(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = openDb(path);
  try {
    db.exec('PRAGMA journal_mode=WAL;');
    transaction(db, () => {
      db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
      db.prepare(`INSERT INTO candidates(candidate_id, first_name, last_name, email, phone)
        VALUES(?,?,?,?,?) ON CONFLICT(candidate_id) DO NOTHING`)
        .run(seed.candidate_id, seed.first_name, seed.last_name, seed.email, seed.phone);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// All callbacks are synchronous. Never hold a SQLite transaction across an HTTP or MCP await.
export function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function summary(db) {
  return db.prepare(`SELECT
    (SELECT count(*) FROM deliveries) AS webhook_deliveries,
    (SELECT count(*) FROM events) AS unique_events,
    (SELECT count(*) FROM calls) AS simulated_calls,
    (SELECT count(*) FROM tool_calls) AS mcp_tool_invocations,
    (SELECT count(*) FROM tool_calls WHERE tool='update_candidate') AS mcp_update_attempts,
    (SELECT count(*) FROM crm_writes) AS successful_crm_writes,
    (SELECT count(*) FROM deliveries WHERE outcome IN ('duplicate','in_progress')) AS duplicate_events,
    (SELECT count(*) FROM deliveries WHERE outcome='failed') AS failed_processing_attempts,
    (SELECT count(*) FROM deliveries WHERE outcome='invalid') AS rejected_inputs`).get();
}
