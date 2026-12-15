// Assemble the `deepseek-bot` npm package: the self-contained server bundle,
// the built UI, the bundled skills and the CLI, with a package.json of its
// own. `deepseek-bot serve` then needs Node 24+ and nothing else.
//
//   pnpm build:server && pnpm exec vite build && node scripts/build-npm-package.mjs
//   cd release/npm && npm pack        # or npm publish --access public
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "release", "npm");
const app = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

for (const required of ["dist-server/index.js", "dist-server/openmausbot.js", "dist/index.html"]) {
  if (!existsSync(join(root, required))) {
    console.error(`missing ${required}: run \`pnpm build:server && pnpm exec vite build\` first`);
    process.exit(1);
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, "dist-server"), join(out, "dist-server"), { recursive: true });
cpSync(join(root, "dist"), join(out, "dist"), { recursive: true });
if (existsSync(join(root, "skills"))) cpSync(join(root, "skills"), join(out, "skills"), { recursive: true });
if (existsSync(join(root, "dist-server", "enterprise"))) throw new Error("Expected an OSS server bundle");
for (const name of ["LICENSE", "NOTICE", "LICENSING.md", "third_party"]) {
  cpSync(join(root, name), join(out, name), { recursive: true });
}

// The bin lives next to the bundle so serverEntry() finds index.js by path.
writeFileSync(join(out, "cli.js"), `#!/usr/bin/env node\nimport "./dist-server/openmausbot.js";\n`);

writeFileSync(
  join(out, "package.json"),
  JSON.stringify(
    {
      name: app.name,
      version: app.version,
      description: "Run the DeepSeek Bot server anywhere and pair your devices to it",
      license: "Apache-2.0",
      type: "module",
      bin: { [app.name]: "cli.js" },
      // Never bundled, so npm installs them beside the server: DuckDB and
      // resvg are native addons that npm picks per platform from their
      // optional packages, the 1Password SDK reads its WebAssembly core
      // from beside itself, and the server loads the Claude Agent SDK and
      // Grok Build's Cursor SDK by name at run time (see loadClaudeSdk and
      // drivers/grok-build/bridge.ts), so they must ship in dependencies.
      dependencies: {
        "@1password/sdk": app.dependencies["@1password/sdk"],
        "@anthropic-ai/claude-agent-sdk": app.dependencies["@anthropic-ai/claude-agent-sdk"],
        "@cursor/sdk": app.dependencies["@cursor/sdk"],
        "@duckdb/node-api": app.dependencies["@duckdb/node-api"],
        "@resvg/resvg-js": app.dependencies["@resvg/resvg-js"],
      },
      files: ["cli.js", "dist-server", "dist", "skills", "LICENSE", "NOTICE", "LICENSING.md", "third_party", "README.md"],
      engines: { node: ">=24" },
      repository: { type: "git", url: "https://github.com/DearLicy/DeepSeek-Bot.git" },
      homepage: "https://github.com/DearLicy/DeepSeek-Bot#readme",
      keywords: ["deepseek-bot", "agents", "self-hosted", "server"],
    },
    null,
    2,
  ) + "\n",
);

writeFileSync(
  join(out, "README.md"),
  `# DeepSeek Bot

The self-hosted OSS server and the original React application. Requires Node 24 or newer.
Install the release archive from this project's own release channel. Run
\`deepseek-bot serve\` to start the server, then use \`deepseek-bot pair\` to connect a browser.
Keep the one-time code private. Data defaults to \`~/.deepseek-bot\`.

The software includes OpenMausBot OSS. See LICENSE, NOTICE, LICENSING.md and third_party/.
`,
);
