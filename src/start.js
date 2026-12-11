import { resolve } from 'node:path';
import { startGateway, jsonLog } from './gateway.js';

const port = Number(process.env.PORT ?? 3030);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be an integer from 0 to 65535.');
const dbPath = resolve(process.env.DB_PATH || './data/gateway.sqlite');
const gateway = await startGateway({ port, dbPath });
jsonLog({ action: 'listening', simulated: true, url: `http://127.0.0.1:${gateway.port}`, dbPath });
process.send?.({ port: gateway.port });
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await gateway.close();
  if (process.connected) process.disconnect();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
// The process harness uses IPC for graceful shutdown on Windows as well as POSIX.
process.on('message', message => { if (message === 'close') void shutdown(); });
