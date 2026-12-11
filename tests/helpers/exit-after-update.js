import { startGateway } from '../../src/gateway.js';

// Terminate only this test child, after the real MCP server replies and before event finalization.
const gateway = await startGateway({ dbPath: process.env.DB_PATH, log(entry) {
  if (entry.action === 'tools/call' && entry.name === 'update_candidate' && entry.isError === false) {
    process.exit(86);
  }
} });
process.send({ port: gateway.port });
process.on('message', async message => {
  if (message === 'close') {
    await gateway.close();
    process.disconnect();
  }
});
