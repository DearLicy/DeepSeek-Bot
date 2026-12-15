import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { installServerRelease, serverReleaseURL } from "./server-release.ts";

describe("DeepSeek Bot server release source", () => {
  const version = "0.1.206";
  const url = "https://github.com/DearLicy/DeepSeek-Bot/releases/download/v0.1.206/DeepSeek-Bot-server-0.1.206.tgz";
  it("installs only the verified file and removes the temporary copy", async () => {
    const digest = createHash("sha256").update("sample").digest("hex");
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === "https://api.github.com/repos/DearLicy/DeepSeek-Bot/releases/latest") return Response.json({ tag_name: "v" + version });
      if (String(input) === url + ".sha256") return new Response(digest + "  server.tgz\n");
      if (String(input) === url) return new Response("sample");
      throw new Error("Unexpected origin");
    });
    const install = vi.fn((file: string) => { expect(readFileSync(file, "utf8")).toBe("sample"); });
    expect(await installServerRelease(["--prefix", "local server"], fetcher, install)).toBe(0);
    expect(install).toHaveBeenCalledWith(expect.any(String), version, resolve("local server"));
    expect(existsSync(install.mock.calls[0]![0])).toBe(false);
  });
  it("refuses invalid selectors, missing checksums and tampered archives", async () => {
    const install = vi.fn();
    expect(serverReleaseURL(version)).toBe(url);
    expect(() => serverReleaseURL("../other")).toThrow(/version/);
    await expect(installServerRelease(["--global", "--prefix", "x"], vi.fn(), install)).rejects.toThrow(/Specify/);
    for (const checksum of ["", "0".repeat(64)]) {
      const fetcher = vi.fn(async (input: string | URL | Request) => new Response(String(input).endsWith(".sha256") ? checksum : "damaged"));
      await expect(installServerRelease(["--global", "--version", version], fetcher, install)).rejects.toThrow(/checksum/);
    }
    expect(install).not.toHaveBeenCalled();
  });
});
