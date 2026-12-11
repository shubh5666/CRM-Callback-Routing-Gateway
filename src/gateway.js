import { resolve } from 'node:path';
import { initialize, summary } from './store.js';
import { callback, candidateId, GatewayError } from './contracts.js';
import { localApp, requireJson, parseJson, httpError, listen } from './http.js';
import { simulator, VomyraVoiceAdapter } from './voice.js';
import { connectCrm } from './mcp/client.js';
import { routeEvent } from './routing.js';

function webhook(db, crm, voice, log) {
  const app = localApp();
  const startDelivery = (req, res, next) => {
    res.locals.delivery = db.prepare('INSERT INTO deliveries DEFAULT VALUES').run().lastInsertRowid;
    next();
  };
  app.post('/webhooks/zoho-recruit', startDelivery, requireJson, parseJson, async (req, res) => {
    const parsed = callback.safeParse(req.body);
    if (!parsed.success) {
      res.locals.fields = parsed.error.issues.map(x => x.path.join('.') || '(body)');
      throw new GatewayError(422, 'invalid_callback');
    }
    const event = parsed.data;
    res.locals.event_id = event.event_id;
    const reply = await routeEvent(db, crm, voice, event, res.locals.delivery);
    if (reply.status === 202) res.set('Retry-After', '1');
    log({ action: 'webhook', delivery: res.locals.delivery, status: reply.status, ...reply.body });
    res.status(reply.status).json(reply.body);
  });
  app.get('/local/summary', (req, res) => res.json({ simulated: true, ...summary(db) }));
  app.get('/local/candidates/:id', async (req, res) => {
    const id = candidateId.safeParse(req.params.id);
    if (!id.success) throw new GatewayError(422, 'invalid_candidate_id');
    res.json({ simulated: true, candidate: await crm.lookup(id.data) });
  });
  app.use((error, req, res, next) => {
    const { status, code } = httpError(error);
    const { delivery, event_id, fields } = res.locals;
    const body = { simulated: true, error: code, fields, event_id };
    if (delivery) {
      try {
        // A rejected claim rolls back the event transaction, leaving the delivery at 'received'.
        const outcome = event_id ? 'failed' : 'invalid';
        db.prepare(`UPDATE deliveries SET outcome=?,detail=?,event_id=? WHERE id=? AND outcome='received'`)
          .run(outcome, code, event_id ?? null, delivery);
        if (event_id && code !== 'event_payload_conflict') {
          body.call_id = db.prepare('SELECT call_id FROM calls WHERE event_id=?').get(event_id)?.call_id ?? null;
        }
      } catch (auditError) {
        log({ action: 'delivery_audit_error', delivery, event_id, code: auditError.code });
      }
    }
    log({ action: 'request_error', delivery, status, ...body, cause: error.cause?.message });
    res.status(status).json(body);
  });
  app.use((req, res) => res.status(404).json({ simulated: true, error: 'route_not_found' }));
  return app;
}

export const jsonLog = entry => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));

export async function startGateway({ dbPath, port = 0, log = jsonLog }) {
  const path = resolve(dbPath);
  const db = initialize(path);
  let voice;
  let crm;
  let gateway;
  async function close() {
    try {
      await gateway?.close();
      await crm?.close();
    } finally {
      await voice?.close();
      db.close();
    }
  }
  try {
    voice = await listen(simulator(db));
    crm = await connectCrm(path, log);
    gateway = await listen(webhook(db, crm, new VomyraVoiceAdapter(voice.port), log), port);
    return { port: gateway.port, voicePort: voice.port, close };
  } catch (error) {
    await close();
    throw error;
  }
}
