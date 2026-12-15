/** 只读计算字符、字节和行数，不读写文件或访问网络。 */
export function measure(text) {
  if (typeof text !== 'string' || text.length > 65536) throw new Error('请输入不超过 65536 个 UTF-16 码元的字符串')
  return JSON.stringify({
    characters: [...text].length,
    bytes: Buffer.byteLength(text),
    lines: text.length === 0 ? 0 : text.split(/\r\n|\r|\n/).length,
  })
}
