import pkg from '../package.json' with { type: 'json' }
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  InitializeRequestSchema,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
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

// requestId is always identical to event.id in v1 events (parseEvent enforces
// equality), so dropping it from MCP event payloads saves tokens without
// losing information. Keep event.hash: PROTOCOL.md documents it as the board
// commit identifier.
function stripRequestId(event: unknown) {
  if (!event || typeof event !== 'object') return event
  const data = (event as { data?: unknown }).data
  if (!data || typeof data !== 'object' || !('requestId' in data)) return event
  const { requestId: _ignored, ...rest } = data as Record<string, unknown>
  return { ...event, data: rest }
}

function forStructuredContent(result: Record<string, unknown>) {
  const slim: Record<string, unknown> = { ...result }
  if ('event' in slim) slim.event = stripRequestId(slim.event)
  if (Array.isArray(slim.events)) slim.events = slim.events.map(stripRequestId)
  if (Array.isArray(slim.related))
    slim.related = slim.related.map(stripRequestId)
  return slim
}

export async function serve(invoke: Invoke) {
  const transport = new StdioServerTransport()
  // Serialize SQLite transactions, while discovery and ping stay responsive.
  let initialized = false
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
    if (method === 'initialize') {
      const init = InitializeRequestSchema.safeParse({
        jsonrpc: '2.0',
        id,
        method,
        params,
      })
      if (!init.success)
        return fail(
          -32602,
          'Send protocolVersion, clientInfo and capabilities to initialize',
        )
      const requested = init.data.params.protocolVersion
      initialized = true
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : LATEST_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: info,
        },
      }
    }
    const requested = params._meta?.[prefix + 'protocolVersion']
    const capabilities = params._meta?.[prefix + 'clientCapabilities']
    const direct =
      !initialized ||
      requested !== undefined ||
      capabilities !== undefined ||
      method === 'server/discover'
    if (direct) {
      if (
        typeof requested !== 'string' ||
        !z.record(z.string(), z.unknown()).safeParse(capabilities).success
      )
        return fail(
          -32602,
          `Send initialize first or supply io.modelcontextprotocol/protocolVersion (${version}) and io.modelcontextprotocol/clientCapabilities in _meta`,
        )
      if (requested !== version)
        return fail(
          -32022,
          `Use ${version} for direct requests or negotiate with initialize`,
          {
            supported: [version],
            requested,
          },
        )
    }
    const complete = (fields: Record<string, unknown>): JSONRPCResponse => ({
      jsonrpc: '2.0',
      id,
      result: direct
        ? {
            resultType: 'complete',
            _meta: { [prefix + 'serverInfo']: info },
            ...fields,
          }
        : fields,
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
    if (method !== 'tools/call')
      return fail(-32601, `Method not found: ${method}`, {
        hint: 'Use tools/list and tools/call (after initialize, or with 2026-07-28 request _meta).',
      })
    if (!tools.some((tool) => tool.name === params.name))
      return fail(-32602, `Unknown tool: ${String(params.name)}`, {
        validTools: tools.map((tool) => tool.name),
      })
    const action = String(params.name).slice(6) as Action
    const call = pending.then(() =>
      invoke(action, params.arguments === undefined ? {} : params.arguments),
    )
    pending = call.then(
      () => {},
      () => {},
    )
    const result = await call
    // Clients that support structured output (Claude Code, Codex) feed
    // structuredContent to the model (Claude Code persists oversized results
    // to a file and previews the first 2KB). Keep content[0].text valid JSON
    // at all sizes (never slice JSON strings) and omit only large patches,
    // pointing to both structuredContent and the CLI fallback in case a
    // client falls back to content.
    const text = JSON.stringify(result, (key, value) =>
      key === 'patch'
        ? '[patch omitted here to avoid duplication; read structuredContent.patch, or run CLI: gitboard inspect \'{"id":"<event.id>"}\' ]'
        : value,
    )
    return complete({
      isError: !result.ok,
      structuredContent: forStructuredContent(result),
      content: [{ type: 'text', text }],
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
