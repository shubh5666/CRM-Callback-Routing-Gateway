import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { lookupResult, updateResult, GatewayError } from '../contracts.js';

export async function connectCrm(dbPath, log) {
  const client = new Client({ name: 'callback-gateway', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./server.js', import.meta.url)), dbPath],
    stderr: 'inherit'
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name);
    if (!['get_candidate', 'update_candidate'].every(name => names.includes(name))) {
      throw new Error('CRM MCP discovery returned an incomplete tool list.');
    }
    log({ action: 'tools/list', transport: 'stdio', server: client.getServerVersion(), tools: names });
  } catch (error) {
    await client.close();
    throw error;
  }

  async function invoke(name, args, schema) {
    let response;
    try {
      response = await client.callTool({ name, arguments: args }, { timeout: 8000 });
    } catch (cause) {
      throw new GatewayError(503, 'crm_connection_failure', { cause });
    }
    log({ action: 'tools/call', name, arguments: args, isError: response.isError === true });
    if (response.isError) {
      const block = response.content?.find(item => item.type === 'text');
      let code;
      try { code = JSON.parse(block?.text).code; } catch { code = 'crm_tool_error'; }
      if (code === 'candidate_not_found') throw new GatewayError(404, code);
      if (code === 'call_origin_mismatch') throw new GatewayError(409, code);
      throw new GatewayError(503, code === 'crm_storage_failure' ? code : 'crm_tool_error');
    }
    const parsed = schema.safeParse(response.structuredContent);
    if (!parsed.success) throw new GatewayError(502, 'invalid_crm_result');
    return parsed.data;
  }

  return {
    async lookup(candidate_id) {
      const result = await invoke('get_candidate', { candidate_id }, lookupResult);
      if (result.candidate.candidate_id !== candidate_id) throw new GatewayError(502, 'invalid_crm_origin');
      return result.candidate;
    },
    async update(args) {
      const result = await invoke('update_candidate', args, updateResult);
      if (!Object.entries(args).every(([key, value]) => result[key] === value)) {
        throw new GatewayError(502, 'invalid_crm_origin');
      }
      return result;
    },
    close: () => client.close()
  };
}
