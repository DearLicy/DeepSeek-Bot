import { createInterface } from 'node:readline'
import { measure } from './dsh-text-tools/metrics.mjs'

const tool = {
  name: 'measure_text',
  description: '统计 Unicode 码点数、UTF-8 字节数和行数。',
  inputSchema: {
    type: 'object', properties: { text: { type: 'string', maxLength: 65536 } },
    required: ['text'], additionalProperties: false,
  },
}

function respond({ method, params }) {
  if (method === 'initialize') {
    const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
    return { result: {
      protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: {} }, serverInfo: { name: 'dsb-text', version: '1.0.0' },
    } }
  }
  if (method === 'ping') return { result: {} }
  if (method === 'tools/list') return { result: { tools: [tool] } }
  if (method === 'tools/call') {
    if (params?.name !== tool.name) return { error: { code: -32602, message: '未找到工具' } }
    try {
      if (!params.arguments || Object.keys(params.arguments).some(key => key !== 'text')) throw new Error('请只提供文本参数')
      return { result: { content: [{ type: 'text', text: measure(params.arguments?.text) }] } }
    } catch (error) {
      return { result: { isError: true, content: [{ type: 'text', text: error.message }] } }
    }
  }
  return { error: { code: -32601, message: '未找到方法' } }
}

function reply(id, body) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n')
}

for await (const line of createInterface({ input: process.stdin })) {
  let input
  try {
    input = JSON.parse(line)
  } catch {
    reply(null, { error: { code: -32700, message: '无法读取请求' } })
    continue
  }
  if (!input || input.jsonrpc !== '2.0' || typeof input.method !== 'string' ||
    !(input.id === undefined || typeof input.id === 'string' || Number.isSafeInteger(input.id))) {
    reply(null, { error: { code: -32600, message: '请求格式无效' } })
    continue
  }
  if (input.id === undefined) continue
  reply(input.id, respond(input))
}
