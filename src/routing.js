import { randomUUID } from 'node:crypto';
import { GatewayError } from './contracts.js';
import { transaction } from './store.js';

const leaseMs = 60000;

function claim(db, event, delivery) {
  const { event_id, data: { candidate_id } } = event;
  const payload = JSON.stringify(event); // Parsed Zod objects use schema key order.
  return transaction(db, () => {
    const prior = db.prepare(`SELECT e.*, c.call_id FROM events e LEFT JOIN calls c USING(event_id)
      WHERE e.event_id=?`).get(event_id);
    const owner = randomUUID();
    let outcome = 'processing';
    if (!prior) {
      db.prepare(`INSERT INTO events(event_id,candidate_id,payload,state,owner,lease_until)
        VALUES(?,?,?,'processing',?,?)`).run(event_id, candidate_id, payload, owner, Date.now() + leaseMs);
    } else if (prior.payload !== payload) {
      outcome = 'conflict';
    } else if (prior.state === 'completed') {
      outcome = 'duplicate';
    } else if (prior.state === 'processing' && prior.lease_until > Date.now()) {
      outcome = 'in_progress';
    } else {
      // A crashed owner cannot finish its delivery. Close the old attempt before granting a new lease.
      db.prepare(`UPDATE deliveries SET outcome='failed',detail='lease_expired'
        WHERE event_id=? AND outcome='processing'`).run(event_id);
      db.prepare(`UPDATE events SET state='processing',owner=?,lease_until=?,last_error=NULL WHERE event_id=?`)
        .run(owner, Date.now() + leaseMs, event_id);
    }
    db.prepare('UPDATE deliveries SET event_id=?,outcome=? WHERE id=?').run(event_id, outcome, delivery);
    return { outcome, owner, call_id: prior?.call_id ?? null };
  });
}

function finish(db, event_id, owner, delivery, state, error = null) {
  return transaction(db, () => {
    const changed = db.prepare('UPDATE events SET state=?,last_error=?,owner=NULL,lease_until=NULL WHERE event_id=? AND owner=?')
      .run(state, error, event_id, owner);
    if (!changed.changes) return false;
    db.prepare('UPDATE deliveries SET outcome=?,detail=? WHERE id=?').run(state, error, delivery);
    return true;
  });
}

function currentResult(db, result) {
  const { state, call_id } = db.prepare(`SELECT state,call_id FROM events LEFT JOIN calls USING(event_id)
    WHERE event_id=?`).get(result.event_id);
  if (state === 'completed') return { status: 200, body: { ...result, call_id, outcome: 'duplicate' } };
  if (state === 'failed') throw new GatewayError(503, 'event_requires_retry');
  return { status: 202, body: { ...result, call_id, outcome: 'in_progress' } };
}

export async function routeEvent(db, crm, voice, event, delivery) {
  const { event_id, data: { candidate_id } } = event;
  const { outcome, owner, call_id } = claim(db, event, delivery);
  const result = { simulated: true, event_id, candidate_id, call_id };
  if (outcome === 'conflict') throw new GatewayError(409, 'event_payload_conflict');
  if (outcome === 'duplicate') return { status: 200, body: { ...result, outcome } };
  if (outcome === 'in_progress') return { status: 202, body: { ...result, outcome } };

  try {
    if (!result.call_id) {
      const candidate = await crm.lookup(candidate_id);
      result.call_id = await voice.initiateCall(event_id, candidate);
    }
    await crm.update({ event_id, candidate_id, call_id: result.call_id });
    if (finish(db, event_id, owner, delivery, 'completed')) {
      return { status: 201, body: { ...result, outcome: 'completed' } };
    }
  } catch (cause) {
    const error = cause instanceof GatewayError ? cause : new GatewayError(500, 'routing_failed', { cause });
    if (finish(db, event_id, owner, delivery, 'failed', error.code)) throw error;
  }
  return currentResult(db, result);
}
