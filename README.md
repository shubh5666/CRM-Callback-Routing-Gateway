# Vomyra CRM Callback Routing Gateway

A recruiter requests a callback for Alex Morgan. If the CRM resends that request after a timeout, the recruiter should see one call on Alex’s record. This local work sample accepts a fake Zoho Recruit callback, creates a simulated Vomyra call, and updates the existing candidate through a connected CRM tool. The quickest way to see both replay and failure recovery is to run the demo.

## Install and run the demo

Use Node.js 22.22.2 or a compatible later version with built-in SQLite. From the folder containing `package.json`, run:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run demo
```

If PowerShell blocks `npm`, use `npm.cmd` for the same commands. The demo starts and stops its own processes. It prints the candidate returned by the CRM tool and the path to each fresh SQLite database under `data/demo/`. You can also inspect a previous run. [Transcript](demo/output.txt) · [Terminal recording](demo/recording.cast)

## What happens to a callback

The webhook accepts JSON in this local fixture format. [Callback fixture](fixtures/callback.json)

```json
{
  "event_id": "evt_vomyra_001",
  "event_type": "candidate.callback_requested",
  "occurred_at": "2026-12-10T09:00:00Z",
  "data": { "candidate_id": "candidate_001" }
}
```

1. Express and Zod validate the request. The gateway records the delivery and claims the event ID in SQLite.
2. The gateway calls `get_candidate` over the Model Context Protocol (MCP) to read Alex’s name and fixture number. [Candidate fixture](fixtures/candidate.json)
3. The voice adapter posts those details to a loopback HTTP simulator. The simulator persists the call and returns `mock_call_evt_vomyra_001` with status `initiated`. Its response explicitly marks the operation as simulated. [Vomyra initiation contract](https://docs.vomyra.com/docs/api-reference/calls/create)
4. The `update_candidate` MCP tool checks that the call, event, and candidate belong together. It writes the call ID, event ID, status, routing time, and result to Alex’s record. A SQLite trigger records a receipt in the same transaction.

The gateway and voice simulator share a Node.js process and listen on separate loopback ports. The CRM runs in a child process with its own SQLite connection. At startup the gateway uses the official MCP SDK to connect over standard input and output and discover both tools before accepting requests. Starting the gateway also starts the MCP server.

## Replay and recovery

| Scenario | HTTP responses in order | Final calls | Final candidate writes |
| --- | --- | ---: | ---: |
| Original callback, then identical replay | `201 completed`, `200 duplicate` | 1 | 1 |
| CRM write blocked, then retry and replay | `503 crm_storage_failure`, `201 completed`, `200 duplicate` | 1 | 1 |

A unique event ID identifies each request. A completed replay returns the saved call ID. An overlapping request receives `202 in_progress` and can be retried. Reusing an ID with a different payload returns `409`.

The failure demo uses a SQLite trigger to reject the first candidate update **after** the call is saved. At that point there is one call and zero candidate writes. Once writes are restored, retry uses the same ID, `mock_call_evt_recovery_001`. If the CRM write has already committed but the gateway stopped before recording completion, the tool uses the receipt to avoid writing again.

## Run the webhook manually

Run `npm start`. From a second PowerShell window in the project directory, repeat the first command to replay the callback. The next two commands show the candidate and the database-backed counts.

```powershell
curl.exe --noproxy "*" -sS -H "Content-Type: application/json" --data-binary "@fixtures/callback.json" http://127.0.0.1:3030/webhooks/zoho-recruit
curl.exe --noproxy "*" -sS http://127.0.0.1:3030/local/candidates/candidate_001
curl.exe --noproxy "*" -sS http://127.0.0.1:3030/local/summary
```

The defaults are `PORT=3030` and `DB_PATH=./data/gateway.sqlite`. To override them, copy `.env.example` to `.env` and edit the values. Startup creates the directory and schema, seeds the candidate if missing, and replaces the older routing receipt trigger when present. No separate migration command is required. Press Ctrl+C to stop the server.

## Tests and repository layout

Run `npm test`. The suite exercises real HTTP and MCP boundaries and checks SQLite rows. It includes simultaneous deliveries across two gateway processes, a restart after a committed CRM write, malformed input, and error reporting when an audit write fails.

```text
src/       Webhook, routing, voice adapter, simulator, and SQLite schema
src/mcp/   MCP client and local CRM tool server
fixtures/  Synthetic candidate and callback
scripts/   Demo runner, fixture helpers, and recorder
tests/     Integration tests and crash-recovery helper
demo/      Recorded execution and transcript
```

## Scope and limitations

The callback envelope and CRM fields belong to this demo. All runtime communication stays on the local machine. The simulator stops at call initiation and has no connection to telephony, billing, or production CRM services. The tools use synthetic data and require no provider credentials.

Replay protection requires the same intact SQLite database and a sender that retries. After a hard stop, a processing claim can take up to 60 seconds to expire. If the MCP child terminates, restart the gateway to reconnect it. A storage failure that prevents an audit write can leave that delivery’s final outcome unavailable in the database.


