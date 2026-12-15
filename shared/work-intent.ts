export const workPrefix = /^\s*\/(work|dsh)(?:\s+|$)/i;
export function isWorkRequest(message: string, role?: string) {
  return workPrefix.test(message) || /工程师|程序员|开发者|开发工程|engineer|developer/i.test(role ?? "") ||
    /(?:修改|修复|新建|编辑|打开|整理|运行|调试|构建|重构|检查|分析|读写|创建|写入|开发|编写|实现).{0,25}(?:代码|程序|项目|文件|工作区|文件夹|脚本|仓库|目录|测试|应用|表格|文档|网页|网站|接口|命令|终端|浏览器)|\b(?:fix|edit|build|run|create|debug|refactor)\b.{0,30}\b(?:file|code|project|test|script|repo|app)\b/iu.test(message);
}
