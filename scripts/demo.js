import assert from 'node:assert/strict';
import { resolve, relative } from 'node:path';
import { startGateway } from '../src/gateway.js';
import { openDb, summary } from '../src/store.js';
import { localRequest } from '../src/http.js';
import { freshDb, send, callback, blockCrmWrites, restoreCrmWrites } from './scenario.js';

function show(label, value) {
  console.log(`${label}\n${JSON.stringify(value, null, 2)}`);
}

async function run(kind) {
  const path = freshDb(resolve('data', 'demo'), `${kind}-`);
  console.log(`\n=== ${kind === 'replay' ? 'Original callback and replay' : 'CRM failure and recovery'} ===`);
  console.log(`SQLite file: ${relative(process.cwd(), path)}`);
  const gateway = await startGateway({ dbPath: path });
  const db = openDb(path);
  try {
    const event = kind === 'replay' ? callback : { ...callback, event_id: 'evt_recovery_001' };
    let savedCallId;
    if (kind === 'recovery') {
      blockCrmWrites(db);
      const failed = await send(gateway.port, event);
      show('First delivery with CRM writes blocked', failed);
      const atFailure = summary(db);
      show('State at failure', atFailure);
      assert.equal(failed.status, 503);
      assert.equal(failed.body.error, 'crm_storage_failure');
      assert.equal(atFailure.successful_crm_writes, 0);
      assert.equal(atFailure.simulated_calls, 1);
      savedCallId = failed.body.call_id;
      assert.equal(typeof savedCallId, 'string');
      restoreCrmWrites(db);
    }
    const first = await send(gateway.port, event);
    show(kind === 'replay' ? 'First delivery' : 'Retry after CRM recovery', first);
    assert.equal(first.status, 201);
    if (kind === 'recovery') assert.equal(first.body.call_id, savedCallId);
    const read = await localRequest(gateway.port, `/local/candidates/${event.data.candidate_id}`);
    show('Candidate returned by get_candidate over MCP', read.body);
    assert.equal(read.body.candidate.last_call_id, first.body.call_id);
    const replay = await send(gateway.port, event);
    show('Replay of the same JSON', replay);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.outcome, 'duplicate');
    assert.equal(replay.body.call_id, first.body.call_id);
    show('MCP server audit', db.prepare('SELECT tool,candidate_id,event_id,outcome,detail FROM tool_calls ORDER BY id').all());
    const counts = summary(db);
    show('Final SQLite counters', counts);
    assert.equal(counts.webhook_deliveries, kind === 'replay' ? 2 : 3);
    assert.equal(counts.simulated_calls, 1);
    assert.equal(counts.unique_events, 1);
    assert.equal(counts.successful_crm_writes, 1);
    assert.equal(counts.mcp_update_attempts, kind === 'replay' ? 1 : 2);
    assert.equal(counts.duplicate_events, 1);
  } finally {
    db.close();
    await gateway.close();
  }
}

await run('replay');
await run('recovery');
