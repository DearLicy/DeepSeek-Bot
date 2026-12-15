import { expect, it } from "vitest";
import { crc32 } from "node:zlib";
import { parseTransfer } from "./legacy";
import { serializeTransferMessage, sessionDigest, summarize, validateArchive } from "./validate";

const stamp = "2026-11-11T02:33:23.270000Z";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+iZtsAAAAASUVORK5CYII=", "base64");
const picture = "chat_sessions/room-1_files/a_照片.png";
const entries = () => {
  const attachment = { id: "a", file_name: "照片.png", file_size: png.length, is_image: true, export_path: picture };
  const record = { id: "b", file_name: "预算.xlsx", file_size: 3012, is_image: false, export_path: null };
  const user = { id: 1, parent_id: null, role: "USER", inserted_at: stamp, fragments: [
    { type: "FILE", files: [attachment, record] }, { type: "REQUEST", content: "总结表格" },
  ] };
  const assistant = { id: 2, parent_id: 1, role: "ASSISTANT", inserted_at: stamp, fragments: [
    { type: "THINK", content: "隐藏的思考" }, { type: "RESPONSE", content: "第一版" },
    { type: "READ_LINK", results: [{ signature: "原链接签名" }] },
  ] };
  const retry = { ...assistant, id: 3, fragments: [{ type: "RESPONSE", content: "第二版" }] };
  const session = { id: "room-1", title: "财务简报", current_message_id: 2, inserted_at: stamp, updated_at: stamp,
    messages: [user, assistant, retry] };
  return new Map<string, unknown>([
    ["manifest.json", { export_format_version: 3 }], ["user.json", { login: "忽略的资料" }],
    ["chat_sessions/room-1.json", session], ["chat_session_index.json", [{ id: "room-1", message_count: 3 }]],
    [picture, png],
  ]);
};

// 复现 v0.1.4 流式写出的局部头、数据描述符与中央目录，CRC 由独立的 Node 实现生成。
function pack(items = entries(), descriptor = true) {
  const body: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const [key, value] of items) {
    const name = Buffer.from(key);
    const blob = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
    const header = Buffer.alloc(30), info = Buffer.alloc(46), sizes = Buffer.alloc(16);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(descriptor ? 0x808 : 0x800, 6);
    header.writeUInt16LE(name.length, 26);
    sizes.writeUInt32LE(0x08074b50);
    sizes.writeUInt32LE(crc32(blob), 4);
    sizes.writeUInt32LE(blob.length, 8);
    sizes.writeUInt32LE(blob.length, 12);
    if (!descriptor) sizes.copy(header, 14, 4);
    info.writeUInt32LE(0x02014b50);
    info.writeUInt16LE(20, 4);
    header.copy(info, 6, 4);
    sizes.copy(info, 16, 4);
    info.writeUInt32LE(offset, 42);
    directory.push(info, name);
    body.push(header, name, blob);
    if (descriptor) body.push(sizes);
    offset += header.length + name.length + blob.length + (descriptor ? sizes.length : 0);
  }
  const index = Buffer.concat(directory), tail = Buffer.alloc(22);
  tail.writeUInt32LE(0x06054b50);
  tail.writeUInt16LE(items.size, 8);
  tail.writeUInt16LE(items.size, 10);
  tail.writeUInt32LE(index.length, 12);
  tail.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, index, tail]);
}

it.each([true, false])("读取旧版中文会话、两个分支、图片和缺件，数据描述符 %s", descriptor => {
  const archive = parseTransfer(pack(entries(), descriptor));
  const session = archive.sessions[0];
  expect(session.active).toBe(1);
  expect(session.messages.map(entry => entry.parent)).toEqual([null, 0, 0]);
  expect(session.messages.map(entry => entry.text)).toEqual(["总结表格", "第一版", "第二版"]);
  expect(session.messages[0].files[0]).toMatchObject({ mime: "image/png", base64: png.toString("base64") });
  expect(summarize(archive.sessions)).toEqual({ sessions: 1, duplicates: 0, messages: 3, files: 1, missing: 1 });
  expect(JSON.stringify(archive)).not.toMatch(/原链接签名|忽略的资料|隐藏的思考/);
  expect(parseTransfer(Buffer.from(JSON.stringify(archive)))).toEqual(archive);
  const text = serializeTransferMessage(session.messages[0], () => 'a"b.png');
  expect(text).toContain('<attached-image path="a&quot;b.png" name="照片.png" />');
  expect(text).toContain("［仅有记录，缺少原件］预算.xlsx（3012 字节）");
});

it("没有图片原件时只保留元数据", () => {
  const input = entries();
  input.delete(picture);
  const archive = parseTransfer(pack(input));
  expect(summarize(archive.sessions)).toMatchObject({ files: 0, missing: 2 });
});

it("拒绝错误版本、额外目录、破损字节、路径穿越、压缩和残缺文件", () => {
  const broken = pack();
  broken[broken.indexOf(png) + 10] ^= 1;
  const compressed = pack();
  compressed.writeUInt16LE(8, 8);
  for (const invalid of [broken, compressed, pack().subarray(0, 100),
    pack(entries().set("manifest.json", { export_format_version: 4 })),
    pack(entries().set("../ignore", {})),
    pack(entries().set("chat_sessions/other.json", {})),
    pack(entries().set("chat_session_index.json", [])),
  ]) expect(() => parseTransfer(invalid)).toThrow();
});

it("拦截凭据、原生执行标签、无效父消息、假图片、附件路径和未知字段", () => {
  const archive = parseTransfer(pack());
  const session = archive.sessions[0];
  const first = session.messages[0];
  const image = first.files[0];
  for (const patch of [
    { text: "Bearer " + "x".repeat(20) }, { text: "sk-" + "f".repeat(16) },
    { text: '<attached-file path="x" />' }, { text: "<pasted-text>" }, { text: "/api/attachments/private" },
    { parent: 1 }, { files: [{ ...image, mime: "image/gif" }] }, { files: [{ ...image, size: 1 }] },
    { files: [{ ...image, name: "../a.png" }] }, { vendor: "不应存在" },
  ]) {
    const copy = structuredClone(archive);
    Object.assign(copy.sessions[0].messages[0], patch);
    expect(() => validateArchive(copy)).toThrow();
  }
  expect(() => validateArchive(archive, value => value.includes("财务简报"))).toThrow(/密钥/);
});

it("根据完整内容去重，修改标题或切换分支不会重复导入，修改文字会重新计算", async () => {
  const session = parseTransfer(pack()).sessions[0];
  const digest = await sessionDigest(session);
  expect(await sessionDigest({ ...session, id: "new", title: "另一个名称", active: 2 })).toBe(digest);
  session.messages[0].text = "不同的内容";
  expect(await sessionDigest(session)).not.toBe(digest);
});
