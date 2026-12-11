import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { openDb, transaction } from '../store.js';
import { lookupArgs, updateArgs, lookupResult, updateResult, GatewayError } from '../contracts.js';

const db = openDb(process.argv[2]);
const audit = db.prepare('INSERT INTO tool_calls(tool,candidate_id,event_id,outcome,detail) VALUES(?,?,?,?,?)');

function lookup({ candidate_id }) {
  const candidate = db.prepare('SELECT * FROM candidates WHERE candidate_id=?').get(candidate_id);
  if (!candidate) throw new GatewayError(404, 'candidate_not_found');
  return { simulated: true, candidate };
}

function update({ event_id, candidate_id, call_id }) {
  const origin = db.prepare(`SELECT 1 FROM calls JOIN events USING(event_id,candidate_id)
    WHERE event_id=? AND candidate_id=? AND call_id=?`).get(event_id, candidate_id, call_id);
  if (!origin) throw new GatewayError(409, 'call_origin_mismatch');
  const saved = db.prepare('SELECT * FROM crm_writes WHERE event_id=?').get(event_id);
  if (saved) return { simulated: true, ...saved, written: false };

  const routed_at = new Date().toISOString();
  const changed = db.prepare(`UPDATE candidates SET last_event_id=?, last_call_id=?, call_status='initiated',
    routed_at=?, routing_result='routed' WHERE candidate_id=?`).run(event_id, call_id, routed_at, candidate_id);
  if (changed.changes !== 1) throw new GatewayError(404, 'candidate_not_found');
  return { simulated: true, event_id, candidate_id, call_id, routed_at, written: true };
}

function register(server, name, description, inputSchema, outputSchema, execute) {
  server.registerTool(name, { description, inputSchema, outputSchema }, args => {
    try {
      const result = transaction(db, () => {
        const data = outputSchema.parse(execute(args));
        audit.run(name, args.candidate_id, args.event_id ?? null, 'ok',
          name === 'get_candidate' ? 'read' : data.written ? 'written' : 'already_written');
        return data;
      });
      return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (cause) {
      // A SQL failure rolls back both the UPDATE and its audit trigger.
      const code = cause instanceof GatewayError ? cause.code : 'crm_storage_failure';
      audit.run(name, args.candidate_id, args.event_id ?? null, 'error', code);
      if (!(cause instanceof GatewayError)) console.error(JSON.stringify({ tool: name, code, message: cause.message }));
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ simulated: true, code }) }] };
    }
  });
}

serveStdio(() => {
  const server = new McpServer({ name: 'local-zoho-recruit', version: '1.0.0' });
  register(server, 'get_candidate', 'Read a seeded synthetic candidate by ID.', lookupArgs, lookupResult, lookup);
  register(server, 'update_candidate', 'Save the simulated routing result once per originating event.',
    updateArgs, updateResult, update);
  return server;
});
