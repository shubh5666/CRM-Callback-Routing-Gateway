CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL, payload TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('processing','failed','completed')),
  owner TEXT, lease_until INTEGER, last_error TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS candidates (
  candidate_id TEXT PRIMARY KEY, first_name TEXT NOT NULL, last_name TEXT NOT NULL,
  email TEXT NOT NULL, phone TEXT NOT NULL, last_event_id TEXT REFERENCES events,
  last_call_id TEXT REFERENCES calls, call_status TEXT, routed_at TEXT, routing_result TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS calls (
  call_id TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE REFERENCES events,
  candidate_id TEXT NOT NULL REFERENCES candidates, request_json TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE IF NOT EXISTS crm_writes (
  event_id TEXT PRIMARY KEY REFERENCES events, candidate_id TEXT NOT NULL REFERENCES candidates,
  call_id TEXT NOT NULL UNIQUE REFERENCES calls, routed_at TEXT NOT NULL
) STRICT;

-- Replace the original all-column trigger when opening an existing demo database.
DROP TRIGGER IF EXISTS audit_candidate_update;
CREATE TRIGGER IF NOT EXISTS audit_routing_update
AFTER UPDATE OF last_event_id,last_call_id,call_status,routed_at,routing_result ON candidates
BEGIN
  INSERT INTO crm_writes VALUES (NEW.last_event_id, NEW.candidate_id, NEW.last_call_id, NEW.routed_at);
END;

CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY, event_id TEXT, outcome TEXT NOT NULL DEFAULT 'received',
  detail TEXT, received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE IF NOT EXISTS tool_calls (
  id INTEGER PRIMARY KEY, tool TEXT NOT NULL, candidate_id TEXT NOT NULL, event_id TEXT,
  outcome TEXT NOT NULL, detail TEXT, at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
