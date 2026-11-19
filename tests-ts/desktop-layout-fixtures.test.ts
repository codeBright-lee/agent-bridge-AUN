import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test("桌面布局样本保存六个插件的来源与控件，不保存会话或账号数据", () => {
  const text = readFileSync(join(process.cwd(), "tests-ts/fixtures/desktop-layouts.json"), "utf8");
  const fixture = JSON.parse(text);
  assert.equal(fixture.schemaVersion, 1);
  assert.deepEqual([...new Set(fixture.samples.map((sample: { agent: string }) => sample.agent))].sort(), ["chatgpt", "doubao", "dsh", "qwenwork", "workbuddy", "zcode"]);
  for (const sample of fixture.samples) {
    assert.ok(sample.source && sample.verification);
    if (sample.userAgent) assert.ok(sample.desktopVersion, `${sample.agent} 真机样本缺少客户端版本`);
    assert.ok(sample.controls.length);
    for (const control of sample.controls) {
      assert.equal(typeof control.selector, "string");
      for (const node of control.matches) {
        assert.equal(typeof node.tag, "string");
        assert.equal(typeof node.visible, "boolean");
        assert.equal(typeof node.blocked, "boolean");
      }
    }
  }
  assert.doesNotMatch(text, /agentid\.cn|wbSeedToken|accountSnapshot|identityKey|C:\\\\Users|"(?:innerText|textContent|chatId|subChatId|sessionId)"\s*:/);
});
