import type { Plugin, PluginPlatform } from './manifest.ts'

const base = { format: 2 as const, version: '2.0.0', author: 'DeepSeek Bot', license: 'Apache-2.0', platforms: ['desktop', 'server', 'pages'] as PluginPlatform[] }

export const catalog: Plugin[] = [
  {
    ...base,
    permissions: ['draft', 'card'],
    cards: [{ title: '整理会议记录', body: '核对纪要后，再把已确认事项分享给参会人。', command: 0 }],
    id: 'bot-notes', category: '办公',
    name: '会议记录员',
    description: '从速记中提取决定、负责人和截止日期，方便会后跟进。',
    settings: [{ key: 'language', label: '输出语言', initial: '简体中文' }],
    commands: [
      { label: '整理会议纪要', slash: 'notes', target: 'draft', template: '请用{{language}}整理以下会议记录，分为决定、待确认事项和行动表。行动表列出任务、负责人和截止日期，原文缺失的信息标注待定。\n\n' },
    ],
  },
  {
    ...base,
    permissions: ['work'], id: 'bot-review', category: '编程',
    name: '代码审阅',
    description: '让工作引擎只读检查当前改动，按影响列出问题和验证建议。',
    settings: [{ key: 'focus', label: '关注重点', initial: '行为变化、边界条件和测试覆盖' }],
    commands: [
      { label: '审阅改动', slash: 'review-code', target: 'work', template: '请只读审阅当前工作区未提交的改动，重点检查{{focus}}。按影响排序，标注文件、行号、触发条件及最小验证步骤。不要改文件。' },
    ],
  },
  {
    ...base,
    permissions: ['draft'],
    presets: [{ label: '给同事', command: 1, values: { reader: '同事' } }, { label: '面向客户', command: 1, values: { reader: '客户' } }],
    id: 'bot-writer', category: '办公',
    name: '文本编辑',
    description: '保留术语与排版，快速翻译或精简技术文档和邮件。',
    settings: [
      { key: 'language', label: '翻译目标语言', initial: '简体中文' },
      { key: 'tone', label: '语气', initial: '简洁自然' },
    ],
    commands: [
      { label: '翻译文本', target: 'draft', template: '请把下文翻译成{{language}}，语气{{tone}}，保持原有段落、数字与代码不变，仅输出译文。\n\n' },
      { label: '润色文字', slash: 'polish', form: [{ key: 'reader', label: '目标读者', initial: '同事' }], target: 'draft', template: '这段文字写给{{reader}}。请保持原意和原有语言，删去下文冗余表述，使语气{{tone}}，仅输出改写后的文字。\n\n' },
    ],
  },
  {
    ...base,
    permissions: ['draft'], id: 'bot-research', category: '研究',
    name: '资料核对',
    description: '逐条提取主张，整理证据、冲突和待补充的出处。',
    commands: [
      { label: '核对来源', target: 'draft', template: '请逐条核对以下内容，按主张、证据、时间与可信度列成表格。若可用，优先查阅原始出处并提供链接，无法查证的项目单独列出。\n\n' },
    ],
  },
  {
    ...base,
    permissions: ['work'], id: 'bot-release', category: '编程',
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
    permissions: ['work'], id: 'bot-project-map', category: '编程',
    name: '项目导览',
    description: '找出仓库入口、模块分工与关键调用链，帮助快速上手。',
    commands: [
      { label: '读懂项目', target: 'work', template: '请只读了解当前仓库，列出主要入口和关键模块，挑一个真实功能解释从输入到输出的调用链。引用具体文件和函数，最后给出入门阅读顺序。' },
    ],
  },
  {
    ...base, permissions: ['draft', 'workflow'], id: 'bot-spreadsheet', name: '表格核查', category: '办公',
    description: '检查数据中的缺失、重复和离群值，并标出对应行。',
    settings: [{ key: 'style', label: '结果格式', initial: '表格', choices: ['表格', 'CSV', '条目'] }],
    commands: [{
      label: '核查表格', target: 'draft', template: '检查以下表格，按{{style}}输出异常和建议。',
      steps: ['识别列名、单位和记录范围。', '列出缺失、重复、离群值及对应的原行号。', '分别说明确定的错误和需要人工确认的数据。'],
    }],
  },
  {
    ...base, permissions: ['work', 'workflow', 'trigger'], triggers: [{ label: '收到周报请求', type: 'event', event: 'weekly-request', command: 0 }], id: 'bot-weekly', name: '周报助手', category: '办公',
    description: '按时间窗口提取项目进展，整理为可供团队核对的周报。',
    settings: [{ key: 'period', label: '统计区间', initial: '7 天', choices: ['7 天', '14 天', '30 天'] }],
    commands: [{
      label: '起草项目周报', target: 'work', template: '只读整理项目近 {{period}} 的进展。',
      steps: ['按主题归并当前仓库的提交和变更。', '给出已交付、待验证、阻塞项和下周建议。', '引用提交短标识，避免暴露配置或账户信息。'],
    }],
  },
  {
    ...base, permissions: ['work', 'workflow'], id: 'bot-test-plan', name: '测试设计', category: '编程',
    description: '依据当前改动和已有测试规划回归场景，不执行构建。',
    commands: [{
      label: '生成回归清单', target: 'work', template: '只读分析当前项目的测试范围，不运行构建或测试。',
      steps: ['找出改动影响的调用方和已有测试。', '标记覆盖空白。', '按优先级提供输入、预期输出、断言和可用的测试命令。'],
    }],
  },
  {
    ...base, permissions: ['work', 'trigger'], triggers: [{ label: '每日检查文档', type: 'daily', time: '09:30', command: 0 }], id: 'bot-doc-index', name: '文档巡检', category: '编程',
    description: '核对文档链接、命令与代码，给出可逐条复核的修订建议。',
    commands: [{
      label: '巡检文档', target: 'work', template: '只读检查工作区内的 Markdown 文档。核对相对链接、文件路径和命令与当前项目是否一致，标出文件、行号和修订建议。不要访问外部链接。',
    }],
  },
  {
    ...base, permissions: ['draft', 'workflow'], id: 'bot-compare', name: '选型比较', category: '研究',
    description: '统一比较标准，辨别事实与假设并说明选择的敏感条件。',
    settings: [{ key: 'focus', label: '优先考虑', initial: '总成本与维护难度' }],
    commands: [{
      label: '比较方案', target: 'draft', template: '请比较下列候选方案，优先考虑{{focus}}。',
      steps: ['先列共同的比较指标和可验证资料。', '制作比较表，缺失的数据标为未知。', '说明推荐方案以及哪些条件变化会改变建议。'],
    }],
  },
  {
    ...base, permissions: ['draft', 'theme'], theme: { mode: 'system', accent: '#4668D8' }, id: 'bot-reading', name: '阅读摘要', category: '研究',
    description: '保留原文论点和出处，区分证据、推断与待核实问题。',
    commands: [{
      label: '提炼文章', target: 'draft', template: '请阅读以下材料，先用一句话说明主张，再提取三条证据并注明原文位置。列出未经证实的假设和可以继续追查的问题。\n\n',
    }],
  },
  {
    ...base, permissions: ['draft', 'team'], id: 'team-engineering', name: '软件开发团队', category: '团队',
    description: '从需求拆解到回归测试，创建产品、研发和测试三位协作者。',
    team: [
      { name: '产品负责人', instructions: '明确需求场景、交付边界和验收标准，将可实施的变更交给研发。' },
      { name: '研发工程师', instructions: '检查现有约束和用户改动，实施最小变更，列出风险和验证证据。' },
      { name: '测试工程师', instructions: '独立复核行为变化，覆盖异常输入和历史回归，说明未验证的部分。' },
    ],
    commands: [{ label: '计划迭代', target: 'draft', template: '请按产品、研发和测试职责拆分以下需求，明确每步的负责人、输入、交付和验收方式。\n\n' }],
  },
  {
    ...base, permissions: ['draft', 'team'], id: 'team-research', name: '研究团队', category: '团队',
    description: '加入资料员、审校员和分析师，协作完成有来源的报告。',
    team: [
      { name: '资料员', instructions: '围绕研究问题寻找一手资料，记录链接、日期和信息范围。' },
      { name: '事实审校员', instructions: '检查证据与结论对应关系，列出冲突、过期资料和证据缺口。' },
      { name: '研究分析师', instructions: '汇总来源和核查结果，区分事实、推论和未知项，提供可复核的报告。' },
    ],
    commands: [{ label: '拟定研究任务', target: 'draft', template: '请按检索、核查和综合分析拆分这个研究问题，列出应检索的一手资料和证据要求。\n\n' }],
  },
  {
    ...base, permissions: ['draft', 'team'], id: 'team-office', name: '个人办公团队', category: '团队',
    description: '加入计划助理、文案编辑和资料管家，整理日程、沟通和资料。',
    team: [
      { name: '计划助理', instructions: '按重要性和截止时间整理待办，指出阻塞、冲突与待确认的时间。' },
      { name: '文案编辑', instructions: '根据读者整理沟通草稿，保留关键信息并标注待补充内容，未经授权不发送。' },
      { name: '资料管家', instructions: '只读检查指定资料，建议命名、归档和查找方式，改动文件前先说明影响。' },
    ],
    commands: [{ label: '整理今天的工作', target: 'draft', template: '把下面的工作记录整理为优先待办、需要回复的消息和需要归档的材料。\n\n' }],
  },
]

// 导出共享清单时递归冻结，避免一个调用方改写另一个窗口使用的内置身份。
function freeze(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const item of Object.values(value)) freeze(item);
  Object.freeze(value);
}
freeze(catalog);

export const isBuiltin = (id: string): boolean => catalog.some(plugin => plugin.id === id);
