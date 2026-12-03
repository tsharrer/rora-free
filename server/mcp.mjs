// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0).
// No dependencies, so the plugin works right after install with only Node 18+.

import { createInterface } from 'node:readline';

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

// tools: an array, or a function returning one (checked on every request).
export function createMcpServer({ name, version, instructions, tools: toolSource }) {
  const current = () => (typeof toolSource === 'function' ? toolSource() : toolSource);

  async function handle(message) {
    const { id, method, params } = message;
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        return {
          protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name, version },
          instructions,
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return {
          tools: current().map(({ name: toolName, description, inputSchema, annotations }) => ({
            name: toolName,
            description,
            inputSchema,
            ...(annotations ? { annotations } : {}),
          })),
        };
      case 'tools/call': {
        const tool = current().find((t) => t.name === params?.name);
        if (!tool) throw rpcError(-32602, `Unknown tool: ${params?.name}`);
        try {
          const result = await tool.handler(params.arguments ?? {});
          return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }] };
        } catch (error) {
          return { content: [{ type: 'text', text: `Error: ${error.message}` }], isError: true };
        }
      }
      default:
        if (id === undefined) return undefined; // notification we do not need
        throw rpcError(-32601, `Method not found: ${method}`);
    }
  }

  return {
    handle,
    listen(input = process.stdin, output = process.stdout) {
      const lines = createInterface({ input, crlfDelay: Infinity });
      // The client went away: stop quietly instead of crashing on a closed pipe.
      output.on('error', () => process.exit(0));
      let pending = 0;
      let closed = false;
      // Exit only after stdout has flushed: on macOS a pipe write is asynchronous, so exiting at once
      // could drop the last replies.
      const maybeExit = () => { if (closed && pending === 0 && input === process.stdin) output.write('', () => process.exit(0)); };
      lines.on('close', () => { closed = true; maybeExit(); });
      const write = (payload) => output.write(`${JSON.stringify(payload)}\n`);
      lines.on('line', async (line) => {
        if (!line.trim()) return;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
          return;
        }
        if (message.id === undefined) {
          handle(message).catch(() => {});
          return;
        }
        pending += 1;
        try {
          const result = await handle(message);
          write({ jsonrpc: '2.0', id: message.id, result: result ?? {} });
        } catch (error) {
          write({ jsonrpc: '2.0', id: message.id, error: { code: error.code ?? -32603, message: error.message } });
        } finally {
          pending -= 1;
          maybeExit();
        }
      });
      return lines;
    },
  };
}

function rpcError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
