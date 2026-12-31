import pkg from '../package.json' with { type: 'json' }
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  isJSONRPCRequest,
  type JSONRPCRequest,
  type JSONRPCResponse,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { inputs, descriptions, type Action } from './protocol.ts'

const version = '2026-07-28'
const info = { name: pkg.name, version: pkg.version }
const prefix = 'io.modelcontextprotocol/'
const tools = (Object.keys(inputs) as Action[]).map((action) => ({
  name: 'board_' + action,
  description: descriptions[action],
  inputSchema: z.toJSONSchema(inputs[action], { io: 'input' }),
}))
type Invoke = (action: Action, input: unknown) => Promise<{ ok: boolean }>

export async function serve(invoke: Invoke) {
  const transport = new StdioServerTransport()
  // Serialize SQLite transactions, while discovery and ping stay responsive.
  let pending = Promise.resolve()
  async function dispatch({
    id,
    method,
    params = {},
  }: JSONRPCRequest): Promise<JSONRPCResponse> {
    const fail = (
      code: number,
      message: string,
      data?: object,
    ): JSONRPCResponse => ({
      jsonrpc: '2.0',
      id,
      error: { code, message, data },
    })
    const requested = params._meta?.[prefix + 'protocolVersion']
    const capabilities = params._meta?.[prefix + 'clientCapabilities']
    if (
      typeof requested !== 'string' ||
      !z.record(z.string(), z.unknown()).safeParse(capabilities).success
    )
      return fail(-32602, 'Missing required MCP request metadata')
    if (requested !== version)
      return fail(-32022, 'Unsupported protocol version', {
        supported: [version],
        requested,
      })
    const complete = (fields: object): JSONRPCResponse => ({
      jsonrpc: '2.0',
      id,
      result: {
        resultType: 'complete',
        _meta: { [prefix + 'serverInfo']: info },
        ...fields,
      },
    })
    if (method === 'server/discover')
      return complete({
        supportedVersions: [version],
        ttlMs: 0,
        cacheScope: 'private',
        capabilities: { tools: {} },
      })
    if (method === 'ping') return complete({})
    if (method === 'tools/list') return complete({ tools })
    if (method !== 'tools/call') return fail(-32601, 'Method not found')
    if (!tools.some((tool) => tool.name === params.name))
      return fail(-32602, 'Unknown tool')
    const action = String(params.name).slice(6) as Action
    const call = pending.then(() =>
      invoke(action, params.arguments === undefined ? {} : params.arguments),
    )
    pending = call.then(
      () => {},
      () => {},
    )
    const result = await call
    return complete({
      isError: !result.ok,
      structuredContent: result,
      content: [{ type: 'text', text: JSON.stringify(result) }],
    })
  }
  transport.onerror = (error) => {
    void transport.send({
      jsonrpc: '2.0',
      error: {
        code: error instanceof SyntaxError ? -32700 : -32600,
        message: error.message,
      },
    })
  }
  transport.onmessage = (message) => {
    if (!isJSONRPCRequest(message)) return
    void dispatch(message)
      .then((response) => transport.send(response))
      .catch((error) => console.error(error))
  }
  await transport.start()
}
