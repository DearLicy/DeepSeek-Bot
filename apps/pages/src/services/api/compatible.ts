import type { CustomProvider } from './providers.js'
import type { MessageParam, MessageStreamEvent, StopReason } from './types.js'

/** 只将纯文本和用户选择的机器人设定发送到兼容端点。官方的文件引用、位置、工具、思考和签名留在本地。 */
export const compatibleRequest = (provider: CustomProvider, system: string, messages: MessageParam[]) => {
  const history: { role: 'system' | 'user' | 'assistant'; content: string }[] = []
  if (system.trim()) {
    history.push({ role: 'system', content: system })
  }
  for (const { role, content } of messages) {
    if (role === 'latest_reminder') {
      continue
    }
    const text = typeof content === 'string' ? content :
      content.map(block => block.type === 'text' ? block.text : '').join('')
    if (role === 'user') {
      if (text.trim()) {
        history.push({ role, content: text })
      }
    } else if (text && history.at(-1)?.role === 'user') {
      history.push({ role, content: text })
    }
  }
  return { model: provider.model, messages: history, stream: true }
}

export const compatibleHeaders = (apiKey: string): Record<string, string> =>
  apiKey ? { Authorization: `Bearer ${apiKey}` } : {}

type Completion = {
  error?: unknown
  choices?: {
    delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown }
    finish_reason?: string | null
  }[]
}

export class CompletionError extends Error {
  readonly failure: 'stream' | 'interrupted' | 'protocol'

  constructor(failure: 'stream' | 'interrupted' | 'protocol') {
    super(failure)
    this.failure = failure
  }
}

/** 将 OpenAI 的增量转换为本地已有的内容块事件，复用聊天记录、停止和分支逻辑。 */
export async function* completionEvents(
  source: AsyncIterable<{ event: string; data: string }>,
  title: string
): AsyncGenerator<MessageStreamEvent> {
  let current: 'text' | 'thinking' | null = null
  let index = -1
  let reason: StopReason | null = null
  for await (const { event, data } of source) {
    if (event === 'error') {
      throw new CompletionError('stream')
    }
    if (data.trim() === '[DONE]') {
      reason ??= 'end_turn'
      break
    }
    if (!data.trim()) {
      continue
    }
    let payload: Completion | null
    try {
      payload = JSON.parse(data)
    } catch {
      throw new CompletionError('protocol')
    }
    if (payload?.error) {
      throw new CompletionError('stream')
    }
    const choice = payload?.choices?.[0]
    if (!choice) {
      continue
    }
    const delta = choice.delta
    const parts = [
      ['thinking', delta?.reasoning_content ?? delta?.reasoning],
      ['text', delta?.content],
    ] as const
    for (const [type, value] of parts) {
      if (typeof value !== 'string' || !value) {
        continue
      }
      if (current !== type) {
        if (current) {
          yield { type: 'content_block_stop', index }
        }
        current = type
        index++
        yield {
          type: 'content_block_start', index,
          content_block: type === 'text' ? { type, text: '' } : { type, thinking: '', signature: '' },
        }
      }
      yield {
        type: 'content_block_delta', index,
        delta: type === 'text' ? { type: 'text_delta', text: value } :
          { type: 'thinking_delta', thinking: value },
      }
    }
    if (choice.finish_reason) {
      reason = choice.finish_reason === 'length' ? 'max_tokens'
        : choice.finish_reason === 'content_filter' ? 'refusal' : 'end_turn'
      break
    }
  }
  if (!reason) {
    throw new CompletionError('interrupted')
  }
  if (!current && reason !== 'refusal') {
    throw new CompletionError('protocol')
  }
  if (current) {
    yield { type: 'content_block_stop', index }
  }
  yield { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null, title } }
  yield { type: 'message_stop' }
}
