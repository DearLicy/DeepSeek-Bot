import { expect, it } from "vitest";
import { containsModelCredential } from "./credentials.ts";

it("阻止把当前渠道的密钥或私有请求头粘贴到插件，允许普通标题", () => {
  const hidden = (text: string) => containsModelCredential(text, {
    deepseek: { key: "official-example" }, openaiCompat: { key: "compat-example" },
  }, {
    custom: {
      driver: "openai-compat", enabled: true, config: {
        apiKeyEnv: "OWN_NAME", key: "custom-example",
        customHeaders: { headers: [{ name: "X-Custom", secret: true, value: "private/value" }] },
      },
      environment: { OWN_NAME: "named-example", OPENAI_COMPAT_PROVIDER: "公开名称" },
    },
  });
  for (const value of ["official-example", "compat-example", "custom-example", "named-example", "private/value", "private%2Fvalue"]) {
    expect(hidden("内容" + value)).toBe(true);
  }
  expect(hidden("公开名称")).toBe(false);
});
