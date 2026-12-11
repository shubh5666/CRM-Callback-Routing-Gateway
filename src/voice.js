import { callRequest, callResponse, fixtureNumber, GatewayError } from './contracts.js';
import { localApp, localRequest, requireJson, parseJson, httpError } from './http.js';
import { transaction } from './store.js';

export function simulator(db) {
  const app = localApp();
  app.post('/v1/calls', requireJson, parseJson, (req, res) => {
    const parsed = callRequest.safeParse(req.body);
    if (!parsed.success) throw new GatewayError(422, 'invalid_call_request');
    const request = parsed.data;
    const { event_id, candidate_id } = request.additional_data;
    const result = transaction(db, () => {
      const saved = db.prepare('SELECT request_json,response_json FROM calls WHERE event_id=?').get(event_id);
      const canonical = JSON.stringify(request);
      if (saved) {
        if (saved.request_json !== canonical) throw new GatewayError(409, 'call_request_conflict');
        return { status: 200, body: JSON.parse(saved.response_json) };
      }
      const origin = db.prepare(`SELECT first_name,last_name,phone FROM candidates JOIN events USING(candidate_id)
        WHERE event_id=? AND candidate_id=?`).get(event_id, candidate_id);
      if (!origin || origin.phone !== request.customer_number ||
          `${origin.first_name} ${origin.last_name}` !== request.customer_name) {
        throw new GatewayError(409, 'call_origin_mismatch');
      }
      const body = { simulated: true, success: true, data: {
        id: `mock_call_${event_id}`, status: 'initiated', assistant_number: fixtureNumber,
        customer_number: request.customer_number, provider: 'local-simulator', additional_data: request.additional_data
      } };
      db.prepare('INSERT INTO calls(call_id,event_id,candidate_id,request_json,response_json) VALUES(?,?,?,?,?)')
        .run(body.data.id, event_id, candidate_id, canonical, JSON.stringify(body));
      return { status: 201, body };
    });
    res.status(result.status).json(result.body);
  });
  app.use((error, req, res, next) => {
    const { status, code } = httpError(error);
    if (status >= 500) console.error(JSON.stringify({ service: 'voice-simulator', code, message: error.message }));
    res.status(status).json({ simulated: true, success: false, error: code });
  });
  app.use((req, res) => res.status(404).json({ simulated: true, success: false, error: 'route_not_found' }));
  return app;
}

export class VomyraVoiceAdapter {
  constructor(port) { this.port = port; }

  async initiateCall(event_id, candidate) {
    const { candidate_id, phone, first_name, last_name } = candidate;
    const body = {
      customer_name: `${first_name} ${last_name}`, customer_number: phone,
      assigned_number: fixtureNumber, additional_data: { event_id, candidate_id }
    };
    let reply;
    try {
      reply = await localRequest(this.port, '/v1/calls', { method: 'POST', body });
    } catch (cause) {
      throw new GatewayError(503, 'simulator_unavailable', { cause });
    }
    const parsed = callResponse.safeParse(reply.body);
    if (![200, 201].includes(reply.status) || !parsed.success) throw new GatewayError(502, 'invalid_voice_result');
    const data = parsed.data.data;
    if (data.additional_data.event_id !== event_id || data.additional_data.candidate_id !== candidate_id ||
        data.customer_number !== phone || data.id !== `mock_call_${event_id}`) {
      throw new GatewayError(502, 'invalid_voice_origin');
    }
    return data.id;
  }
}
