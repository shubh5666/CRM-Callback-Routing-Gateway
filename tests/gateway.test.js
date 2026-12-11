import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync, rmdirSync } from 'node:fs';
import { startGateway } from '../src/gateway.js';
import { connectCrm } from '../src/mcp/client.js';
import { VomyraVoiceAdapter } from '../src/voice.js';
import { routeEvent } from '../src/routing.js';
import { openDb, summary } from '../src/store.js';
import { localRequest } from '../src/http.js';
import { fixtureAssistant } from '../src/contracts.js';
import { freshDb, send, callback, blockCrmWrites, restoreCrmWrites } from '../scripts/scenario.js';

const expectedCall = 'mock_call_evt_vomyra_001';
const { event_id, data: { candidate_id } } = callback;
const other = { ...callback, event_id: 'evt_independent_002' };
function removeTestDb(path) {
  for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
  rmdirSync(dirname(path));
}

async function setup(t) {
  // A single teardown closes SQLite and the MCP process before releasing the test directory.
  const path = freshDb(tmpdir(), 'vomyra-test-');
  const logs = [];
  const gateway = await startGateway({ dbPath: path, log: entry => logs.push(entry) });
  const db = openDb(path);
  t.after(async () => {
    db.close();
    await gateway.close();
    removeTestDb(path);
  });
  return { ...gateway, db, path, logs };
}

function counts(db, expected) {
  const actual = summary(db);
  for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key);
}
const oneCandidate = db => db.prepare('SELECT * FROM candidates WHERE candidate_id=?').get(candidate_id);

test('malformed candidate URL returns a client error before tool invocation', async t => {
  const { port, db } = await setup(t);
  const reply = await localRequest(port, '/local/candidates/%');
  assert.deepEqual(reply, { status: 400, body: { simulated: true, error: 'invalid_url_encoding' } });
  counts(db, { mcp_tool_invocations: 0 });
});

test('audit storage failure preserves the JSON error response and permits retry', async t => {
  const { port, db, logs } = await setup(t);
  db.exec(`CREATE TRIGGER deny_audit BEFORE UPDATE ON deliveries
    BEGIN SELECT RAISE(ABORT,'fixture audit write blocked'); END;`);
  const failed = await send(port);
  assert.deepEqual(failed, { status: 500, body: { simulated: true, error: 'internal_error', event_id } });
  assert.ok(logs.some(entry => entry.action === 'delivery_audit_error'));
  counts(db, { unique_events: 0, simulated_calls: 0, successful_crm_writes: 0 });
  db.exec('DROP TRIGGER deny_audit');
  assert.equal((await send(port)).status, 201);
  counts(db, { unique_events: 1, simulated_calls: 1, successful_crm_writes: 1 });
});

test('valid callback discovers MCP tools, initiates a call and updates the originating candidate', async t => {
  const { port, db, logs } = await setup(t);
  assert.equal(oneCandidate(db).last_call_id, null);
  const reply = await send(port);
  assert.deepEqual(reply, { status: 201, body: {
    simulated: true, event_id, candidate_id, call_id: expectedCall, outcome: 'completed'
  } });
  assert.deepEqual(logs.find(x => x.action === 'tools/list').tools.sort(), ['get_candidate', 'update_candidate']);
  assert.deepEqual(logs.filter(x => x.action === 'tools/call').map(x => x.name), ['get_candidate', 'update_candidate']);
  const record = oneCandidate(db);
  assert.equal(record.last_call_id, expectedCall);
  assert.equal(record.last_event_id, event_id);
  assert.equal(record.routing_result, 'routed');
  assert.equal(record.call_status, 'initiated');
  assert.ok(Date.parse(record.routed_at));
  assert.equal(db.prepare('SELECT count(*) AS n FROM candidates').get().n, 1);
  counts(db, { simulated_calls: 1, successful_crm_writes: 1, mcp_update_attempts: 1, failed_processing_attempts: 0 });
});

test('equivalent replay returns the persisted call and leaves the candidate untouched', async t => {
  const { port, db } = await setup(t);
  await send(port);
  const before = oneCandidate(db);
  const reordered = Object.fromEntries(Object.entries(callback).reverse());
  const replay = await send(port, reordered);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.outcome, 'duplicate');
  assert.equal(replay.body.call_id, expectedCall);
  assert.deepEqual(oneCandidate(db), before);
  counts(db, { webhook_deliveries: 2, unique_events: 1, simulated_calls: 1, mcp_tool_invocations: 2,
    mcp_update_attempts: 1, successful_crm_writes: 1, duplicate_events: 1 });
});

test('distinct event IDs independently update the same candidate', async t => {
  const { port, db } = await setup(t);
  await send(port);
  const second = await send(port, other);
  assert.equal(second.status, 201);
  assert.notEqual(second.body.call_id, expectedCall);
  assert.equal(oneCandidate(db).last_event_id, other.event_id);
  counts(db, { unique_events: 2, simulated_calls: 2, successful_crm_writes: 2 });
});

test('invalid IDs, timestamps, unknown fields, media types, size and malformed JSON have no side effects', async t => {
  const { port, db } = await setup(t);
  const invalid = [{}, { ...callback, event_id: 'wrong' }, { ...callback, data: { candidate_id: 'wrong' } },
    { ...callback, occurred_at: 'yesterday' }, { ...callback, url: 'unused' }, { ...callback, event_type: 'unrelated' }];
  for (const body of invalid) assert.equal((await send(port, body)).status, 422);
  for (const [raw, contentType, expected] of [
    ['{', 'application/json', 400], ['{}', 'text/plain', 415], [' '.repeat(17000), 'application/json', 413]
  ]) {
    const reply = await localRequest(port, '/webhooks/zoho-recruit', { method: 'POST', raw, contentType });
    assert.equal(reply.status, expected);
  }
  counts(db, { rejected_inputs: 9, webhook_deliveries: 9, unique_events: 0, simulated_calls: 0,
    successful_crm_writes: 0, mcp_tool_invocations: 0 });
});

test('a failed CRM transaction preserves the call, retries the MCP update and writes once', async t => {
  const { port, db } = await setup(t);
  blockCrmWrites(db);
  const first = await send(port);
  assert.equal(first.status, 503);
  assert.equal(first.body.error, 'crm_storage_failure');
  assert.equal(first.body.call_id, expectedCall);
  assert.equal(oneCandidate(db).last_event_id, null);
  assert.equal(db.prepare('SELECT state FROM events').get().state, 'failed');
  counts(db, { simulated_calls: 1, successful_crm_writes: 0, mcp_update_attempts: 1, failed_processing_attempts: 1 });
  restoreCrmWrites(db);
  const retry = await send(port);
  assert.equal(retry.status, 201);
  assert.equal(retry.body.call_id, first.body.call_id);
  assert.equal((await send(port)).body.outcome, 'duplicate');
  assert.deepEqual(db.prepare("SELECT outcome FROM tool_calls WHERE tool='update_candidate' ORDER BY id").all()
    .map(x => x.outcome), ['error', 'ok']);
  counts(db, { simulated_calls: 1, successful_crm_writes: 1, duplicate_events: 1, mcp_update_attempts: 2 });
});

test('20 concurrent deliveries across two independent gateway processes issue one update', async t => {
  const path = freshDb(tmpdir(), 'vomyra-test-');
  t.after(() => removeTestDb(path));
  const replies = await inNewProcess(path, left => inNewProcess(path, right =>
    Promise.all(Array.from({ length: 20 }, (_, index) => send(index % 2 ? left : right)))));
  assert.equal(replies.filter(reply => reply.status === 201).length, 1);
  assert.ok(replies.every(reply => [200, 201, 202].includes(reply.status)));
  const db = openDb(path);
  try {
    counts(db, { webhook_deliveries: 20, unique_events: 1, simulated_calls: 1, successful_crm_writes: 1,
      mcp_update_attempts: 1, duplicate_events: 19 });
  } finally { db.close(); }
});

async function inNewProcess(path, work, entry = '../src/start.js') {
  const child = fork(new URL(entry, import.meta.url), [], {
    env: { ...process.env, DB_PATH: path, PORT: '0' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  const stopped = once(child, 'exit');
  try {
    const [ready] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(20000) }),
      stopped.then(([code]) => { throw new Error(`Gateway exited before ready (${code}).`); })
    ]);
    return await work(ready.port, stopped);
  } finally {
    if (child.connected) child.send('close');
    if (child.exitCode === null && child.signalCode === null) await stopped;
  }
}

test('restarting the gateway and MCP processes preserves replay protection', async t => {
  const path = freshDb(tmpdir(), 'vomyra-test-');
  t.after(() => removeTestDb(path));
  const first = await inNewProcess(path, port => send(port));
  const replay = await inNewProcess(path, port => send(port));
  assert.equal(first.status, 201);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.call_id, first.body.call_id);
  const db = openDb(path);
  try { counts(db, { webhook_deliveries: 2, simulated_calls: 1, mcp_update_attempts: 1, successful_crm_writes: 1 }); }
  finally { db.close(); }
});

test('event ID reused with a different payload returns conflict', async t => {
  const { port, db } = await setup(t);
  await send(port);
  const reply = await send(port, { ...callback, data: { candidate_id: 'candidate_002' } });
  assert.equal(reply.status, 409);
  assert.equal(Object.hasOwn(reply.body, 'call_id'), false);
  counts(db, { simulated_calls: 1, successful_crm_writes: 1, mcp_update_attempts: 1 });
});

test('an unknown candidate yields 404 before a simulated call can start', async t => {
  const { port, db } = await setup(t);
  assert.equal((await send(port, { ...callback, data: { candidate_id: 'candidate_unknown' } })).status, 404);
  counts(db, { simulated_calls: 0, successful_crm_writes: 0, mcp_update_attempts: 0, failed_processing_attempts: 1 });
});

test('the simulator validates its local call profile and durably deduplicates direct HTTP retries', async t => {
  const { port, voicePort, db } = await setup(t);
  await send(port);
  const { request_json, response_json } = db.prepare('SELECT * FROM calls').get();
  const body = JSON.parse(request_json);
  const post = data => localRequest(voicePort, '/v1/calls', { method: 'POST', body: data });
  const repeat = await post(body);
  assert.equal(repeat.status, 200);
  assert.deepEqual(repeat.body, JSON.parse(response_json));
  assert.equal((await post({ ...body, assistant_id: fixtureAssistant })).status, 422);
  assert.equal((await post({ ...body, assigned_number: undefined })).status, 422);
  assert.equal((await post({ ...body, customer_number: '123' })).status, 422);
  assert.equal((await post({ ...body, customer_name: 'Another Candidate' })).status, 409);
  assert.equal((await post({ ...body, assigned_number: undefined, assistant_id: fixtureAssistant })).status, 409);
  counts(db, { simulated_calls: 1, successful_crm_writes: 1 });
});

test('a retry after a committed CRM write and failed completion preserves a newer candidate result', async t => {
  const { port, db } = await setup(t);
  db.exec(`CREATE TRIGGER fixture_block_completion BEFORE UPDATE ON events WHEN NEW.state='completed'
    BEGIN SELECT RAISE(ABORT,'fixture completion unavailable'); END;`);
  const first = await send(port);
  assert.equal(first.status, 500);
  counts(db, { simulated_calls: 1, successful_crm_writes: 1, failed_processing_attempts: 1 });
  db.exec('DROP TRIGGER fixture_block_completion');
  assert.equal((await send(port, other)).status, 201);
  const newer = oneCandidate(db);
  assert.equal((await send(port)).status, 201);
  assert.deepEqual(oneCandidate(db), newer);
  assert.equal(db.prepare('SELECT detail FROM tool_calls ORDER BY id DESC LIMIT 1').get().detail, 'already_written');
  counts(db, { simulated_calls: 2, mcp_update_attempts: 3, successful_crm_writes: 2 });
});

test('a live lease yields 202 and a redelivery can reclaim an expired lease', async t => {
  const { port, db } = await setup(t);
  db.prepare(`INSERT INTO events(event_id,candidate_id,payload,state,owner,lease_until)
    VALUES(?,?,?,'processing','prior-owner',?)`).run(event_id, candidate_id, JSON.stringify(callback), Date.now() + 60000);
  assert.equal((await send(port)).status, 202);
  counts(db, { simulated_calls: 0, successful_crm_writes: 0 });
  db.prepare('UPDATE events SET lease_until=0 WHERE event_id=?').run(event_id);
  assert.equal((await send(port)).status, 201);
  counts(db, { unique_events: 1, simulated_calls: 1, successful_crm_writes: 1 });
});

test('a separate SQL witness observes one update to the chosen candidate and zero inserts or deletes', async t => {
  const { port, db, path } = await setup(t);
  db.prepare(`INSERT INTO candidates(candidate_id,first_name,last_name,email,phone)
    VALUES('candidate_002','Casey','Reed','casey@example.test','+12025550143')`).run();
  const original = oneCandidate(db);
  db.exec(`CREATE TABLE witness(op TEXT, candidate_id TEXT);
    CREATE TRIGGER witness_update AFTER UPDATE ON candidates BEGIN INSERT INTO witness VALUES('update',NEW.candidate_id); END;
    CREATE TRIGGER witness_insert AFTER INSERT ON candidates BEGIN INSERT INTO witness VALUES('insert',NEW.candidate_id); END;
    CREATE TRIGGER witness_delete AFTER DELETE ON candidates BEGIN INSERT INTO witness VALUES('delete',OLD.candidate_id); END;`);
  const event = { ...callback, data: { candidate_id: 'candidate_002' } };
  assert.equal((await send(port, event)).status, 201);
  assert.equal((await send(port, event)).status, 200);
  const crm = await connectCrm(path, () => {});
  try {
    await assert.rejects(crm.update({ candidate_id, event_id, call_id: expectedCall }), { code: 'call_origin_mismatch' });
    assert.equal((await crm.lookup('candidate_002')).last_call_id, expectedCall);
  } finally { await crm.close(); }
  assert.deepEqual(oneCandidate(db), original);
  assert.deepEqual(db.prepare('SELECT * FROM witness').all().map(x => [x.op,x.candidate_id]), [['update','candidate_002']]);
});

test('ordinary profile edits preserve routing receipts and retrying a saved voice request returns its original result', async t => {
  const { port, voicePort, db } = await setup(t);
  await send(port);
  const { request_json, response_json } = db.prepare('SELECT * FROM calls').get();
  db.prepare('UPDATE candidates SET first_name=? WHERE candidate_id=?').run('Alexandra', candidate_id);
  const replay = await localRequest(voicePort, '/v1/calls', { method: 'POST', body: JSON.parse(request_json) });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, JSON.parse(response_json));
  counts(db, { simulated_calls: 1, successful_crm_writes: 1 });
});

test('a crash after the CRM commit is recovered and the interrupted delivery is accounted for', async t => {
  const path = freshDb(tmpdir(), 'vomyra-test-');
  t.after(() => removeTestDb(path));
  await inNewProcess(path, async (port, stopped) => {
    await assert.rejects(send(port), { code: 'ECONNRESET' });
    assert.equal((await stopped)[0], 86);
  }, './helpers/exit-after-update.js');
  const db = openDb(path);
  try {
    assert.equal(db.prepare('SELECT state FROM events').get().state, 'processing');
    counts(db, { successful_crm_writes: 1, simulated_calls: 1 });
    const before = oneCandidate(db);
    await inNewProcess(path, async port => {
      assert.equal((await send(port)).status, 202);
      // Advance only the claim deadline so this regression does not need a one-minute sleep.
      db.prepare('UPDATE events SET lease_until=0 WHERE event_id=?').run(event_id);
      assert.equal((await send(port)).status, 201);
      assert.equal((await send(port)).status, 200);
    });
    assert.deepEqual(oneCandidate(db), before);
    const interrupted = db.prepare('SELECT outcome,detail FROM deliveries ORDER BY id LIMIT 1').get();
    assert.equal(interrupted.outcome, 'failed');
    assert.equal(interrupted.detail, 'lease_expired');
    counts(db, { successful_crm_writes: 1, simulated_calls: 1, mcp_update_attempts: 2, failed_processing_attempts: 1 });
  } finally { db.close(); }
});

test('a rejected SQL claim records the failed attempt and permits a clean retry', async t => {
  const { port, db } = await setup(t);
  db.exec(`CREATE TRIGGER review_deny_claim BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'event store unavailable'); END;`);
  assert.equal((await send(port)).status, 500);
  counts(db, { webhook_deliveries: 1, failed_processing_attempts: 1, successful_crm_writes: 0, simulated_calls: 0 });
  db.exec('DROP TRIGGER review_deny_claim');
  assert.equal((await send(port)).status, 201);
  counts(db, { unique_events: 1, successful_crm_writes: 1, simulated_calls: 1 });
});

test('a late MCP acknowledgment returns the result from the new lease owner', async t => {
  const { port, voicePort, db, path } = await setup(t);
  const crm = await connectCrm(path, () => {});
  const committed = Promise.withResolvers();
  const release = Promise.withResolvers();
  const delayed = { ...crm, async update(args) {
    const reply = await crm.update(args);
    committed.resolve();
    await release.promise;
    return reply;
  } };
  const delivery = db.prepare('INSERT INTO deliveries DEFAULT VALUES').run().lastInsertRowid;
  const first = routeEvent(db, delayed, new VomyraVoiceAdapter(voicePort), callback, delivery);
  try {
    await Promise.race([committed.promise, first.then(() => { throw new Error('Expected a pending acknowledgment'); })]);
    db.prepare('UPDATE events SET lease_until=0 WHERE event_id=?').run(event_id);
    assert.equal((await send(port)).status, 201);
    release.resolve();
    const late = await first;
    assert.equal(late.status, 200);
    assert.equal(late.body.outcome, 'duplicate');
    assert.equal(late.body.call_id, expectedCall);
    counts(db, { successful_crm_writes: 1, simulated_calls: 1, failed_processing_attempts: 1 });
  } finally {
    release.resolve();
    await Promise.allSettled([first]);
    await crm.close();
  }
});
