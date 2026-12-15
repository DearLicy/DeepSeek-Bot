import { defineTool } from '@deepseek-ai/dsh-tools'
import { measure } from './metrics.mjs'

export const name = 'dsb-text-tools'
export const inject = ['tools']

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'measure_text',
    description: '统计短文本的 Unicode 码点数、UTF-8 字节数和行数。',
    parameters: { text: { type: 'string', required: true, description: '需要统计的文本。' } },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute({ text }) {
      return measure(text)
    },
  }))
}
