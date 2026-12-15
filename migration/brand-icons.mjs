import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Resvg } from "@resvg/resvg-js";

const svg = readFileSync("public/app-icon.svg", "utf8");
assert.equal(readFileSync("build/icon.svg", "utf8"), svg, "Web and desktop artwork differ");
const rasters = new Map();
function png(size) {
  if (!rasters.has(size)) {
    const image = new Resvg(svg, { fitTo: { mode: "width", value: size } }).render();
    assert.equal(image.width, size);
    assert.equal(image.height, size);
    rasters.set(size, image.asPng());
  }
  return rasters.get(size);
}

function ico(sizes) {
  // Windows Vista and later read PNG images from ICO directory entries.
  const table = Buffer.alloc(6 + 16 * sizes.length);
  table.writeUInt16LE(1, 2);
  table.writeUInt16LE(sizes.length, 4);
  let offset = table.length;
  const images = sizes.map((size, i) => {
    const data = png(size);
    const row = 6 + 16 * i;
    table[row] = table[row + 1] = size === 256 ? 0 : size;
    table.writeUInt16LE(1, row + 4);
    table.writeUInt16LE(32, row + 6);
    table.writeUInt32LE(data.length, row + 8);
    table.writeUInt32LE(offset, row + 12);
    offset += data.length;
    return data;
  });
  return Buffer.concat([table, ...images]);
}

function icnsChunk(type, data) {
  const header = Buffer.alloc(8);
  header.write(type, 0, 4, "ascii");
  header.writeUInt32BE(data.length + 8, 4);
  return Buffer.concat([header, data]);
}

mkdirSync("build/icon.iconset", { recursive: true });
for (const size of [16, 32, 64, 128, 256, 512]) {
  const base = `build/icon.iconset/icon_${size}x${size}`;
  writeFileSync(base + ".png", png(size));
  writeFileSync(base + "@2x.png", png(size * 2));
}
const mac = { icp4: 16, icp5: 32, icp6: 64, ic07: 128, ic08: 256, ic09: 512, ic10: 1024, ic11: 32, ic12: 64, ic13: 256, ic14: 512 };
const chunks = Object.entries(mac).map(([tag, size]) => icnsChunk(tag, png(size)));
writeFileSync("build/icon.icns", icnsChunk("icns", Buffer.concat(chunks)));
writeFileSync("build/icon.ico", ico([16, 24, 32, 48, 64, 128, 256]));
writeFileSync("build/icon-1024.png", png(1024));
writeFileSync("electron/resources/app-icon.png", png(1024));
writeFileSync("public/app-icon-192.png", png(192));
writeFileSync("public/app-icon-512.png", png(512));
writeFileSync("public/apple-touch-icon.png", png(180));
