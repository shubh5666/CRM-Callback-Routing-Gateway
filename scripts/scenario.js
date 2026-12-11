import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import callback from '../fixtures/callback.json' with { type: 'json' };
import { localRequest } from '../src/http.js';

export { callback };
export const send = (port, body = callback) => localRequest(port, '/webhooks/zoho-recruit', { method: 'POST', body });
export function freshDb(parent, prefix) {
  mkdirSync(parent, { recursive: true });
  return join(mkdtempSync(join(parent, prefix)), 'gateway.sqlite');
}

// Only used by the demo and tests, each in its own database. No failure switch on the webhook.
export function blockCrmWrites(db) {
  db.exec(`CREATE TRIGGER fixture_crm_unavailable BEFORE UPDATE ON candidates BEGIN
    SELECT RAISE(ABORT, 'fixture CRM temporarily unavailable'); END;`);
}
export function restoreCrmWrites(db) { db.exec('DROP TRIGGER fixture_crm_unavailable'); }
