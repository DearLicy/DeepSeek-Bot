import type { Plugin } from './registry.js'

const base = { format: 1 as const, version: '1.0.0', author: 'DeepSeek Bot' }

export const catalog: Plugin[] = [
  {
    ...base,
    id: 'bot-notes',
    name: '会议记录员',
    description: '从速记中提取决定、负责人和截止日期，方便会后跟进。',
    settings: [{ key: 'language', label: '输出语言', initial: '简体中文' }],
    commands: [
      { label: '整理会议纪要', target: 'draft', template: '请用{{language}}整理以下会议记录，分为决定、待确认事项和行动表。行动表列出任务、负责人和截止日期，原文缺失的信息标注待定。\n\n' },
    ],
  },
  {
    ...base,
    id: 'bot-review',
    name: '代码审阅',
    description: '让 Harness 只读检查当前改动，按影响列出问题和验证建议。',
    settings: [{ key: 'focus', label: '关注重点', initial: '行为变化、边界条件和测试覆盖' }],
    commands: [
      { label: '审阅改动', target: 'work', template: '请只读审阅当前工作区未提交的改动，重点检查{{focus}}。按影响排序，标注文件、行号、触发条件及最小验证步骤。不要改文件。' },
    ],
  },
  {
    ...base,
    id: 'bot-writer',
    name: '双语编辑',
    description: '保留术语与排版，快速翻译或精简技术文档和邮件。',
    settings: [
      { key: 'language', label: '翻译目标语言', initial: '英文' },
      { key: 'tone', label: '语气', initial: '简洁自然' },
    ],
    commands: [
      { label: '翻译文本', target: 'draft', template: '请把下文翻译成{{language}}，语气{{tone}}，保持原有段落、数字与代码不变，仅输出译文。\n\n' },
      { label: '润色文字', target: 'draft', template: '请保持原意和原有语言，删去下文冗余表述，使语气{{tone}}，仅输出改写后的文字。\n\n' },
    ],
  },
  {
    ...base,
    id: 'bot-research',
    name: '资料核对',
    description: '逐条提取主张，整理证据、冲突和待补充的出处。',
    commands: [
      { label: '核对来源', target: 'draft', template: '请逐条核对以下内容，按主张、证据、时间与可信度列成表格。若可用，优先查阅原始出处并提供链接，无法查证的项目单独列出。\n\n' },
    ],
  },
  {
    ...base,
    id: 'bot-release',
    name: '发布助手',
    description: '配合代码审阅，生成变更摘要、验证清单和发布说明。',
    requires: [{ id: 'bot-review', minVersion: '1.0.0' }],
    settings: [{ key: 'audience', label: '发布说明读者', initial: '终端用户' }],
    commands: [
      { label: '准备发布说明', target: 'work', template: '请读取工作区的提交记录、当前改动和已有的审阅结果。为{{audience}}草拟发布说明，再为维护者单列待验证项。不要执行提交、推送或发布。' },
    ],
  },
  {
    ...base,
    id: 'bot-project-map',
    name: '项目导览',
    description: '找出仓库入口、模块分工与关键调用链，帮助快速上手。',
    commands: [
      { label: '读懂项目', target: 'work', template: '请只读了解当前仓库，列出主要入口和关键模块，挑一个真实功能解释从输入到输出的调用链。引用具体文件和函数，最后给出入门阅读顺序。' },
    ],
  },
]
