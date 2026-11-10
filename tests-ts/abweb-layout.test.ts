import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import test from "node:test";

const run = promisify(execFile);
const browser = process.env.ABWEB_TEST_BROWSER || "/usr/bin/google-chrome";

for (const [width, height] of [[1920, 1100], [1280, 900], [620, 1100]]) {
  test(`ABWeb 通道在 ${width}×${height} 窗口折叠后填满剩余高度，展开时仍可滚动`, async (t) => {
    try { await access(browser); } catch { t.skip("未安装 Chrome；可通过 ABWEB_TEST_BROWSER 指定浏览器执行布局验收"); return; }
    const dir = await mkdtemp(join(tmpdir(), "abweb-layout-"));
    try {
      const [html, css] = await Promise.all([
        readFile("src-ts/plugins/abweb/public/index.html", "utf8"),
        readFile("src-ts/plugins/abweb/public/style.css", "utf8"),
      ]);
      const script = `<script>
        (() => {
          const frame = document.createElement('iframe');
          frame.className = 'channel-frame';
          frame.srcdoc = '<div style="height:2000px">AUN 通道内容</div>';
          document.querySelector('#channel-panel').append(frame);
          const blocks = ['version-management', 'plugin-trust-details', 'installed-plugins'].map(id => document.getElementById(id));
          const results = [];
          for (const open of [false, true, false]) {
            blocks.forEach(block => block.open = open);
            const rect = frame.getBoundingClientRect();
            results.push({ open, top: rect.top, bottom: rect.bottom, height: rect.height, viewport: innerHeight });
          }
          document.getElementById('channel-settings').open = false;
          const hidden = !frame.checkVisibility();
          document.body.append(Object.assign(document.createElement('pre'), { id: 'layout-results', textContent: JSON.stringify({ results, hidden }) }));
        })();
      </script>`;
      const page = join(dir, "layout.html");
      await writeFile(page, html.replace('<link rel="stylesheet" href="/abweb/style.css">', `<style>${css}</style>`).replace('<script src="/abweb/app.js"></script>', script));
      const { stdout } = await run(browser, [
        "--headless=new", "--disable-gpu", "--disable-extensions", "--no-first-run",
        `--user-data-dir=${join(dir, "profile")}`, `--window-size=${width},${height}`,
        "--virtual-time-budget=2000", "--dump-dom", pathToFileURL(page).href,
      ], { timeout: 15000, maxBuffer: 1024 * 1024 });
      const output = stdout.match(/<pre id="layout-results">([^<]+)<\/pre>/);
      assert.ok(output, "浏览器应完成折叠、展开和重新折叠后的布局测量");
      const { results, hidden } = JSON.parse(output[1]);
      for (const result of results) {
        assert.ok(result.height >= 430, `通道至少保留 430px 可滚动高度：${JSON.stringify(result)}`);
        if (!result.open && result.viewport - result.top >= 430) {
          assert.ok(result.bottom >= result.viewport - 50 && result.bottom <= result.viewport, `折叠后通道应延伸到视口下沿：${JSON.stringify(result)}`);
        }
      }
      assert.equal(hidden, true, "关闭 Channel 设置时 iframe 应随之隐藏");
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  });
}

test("模型配置右上角操作滚动后仍可见，保存按钮提交原表单并保留原生校验", async (t) => {
  try { await access(browser); } catch { t.skip("未安装 Chrome；可通过 ABWEB_TEST_BROWSER 指定浏览器执行布局验收"); return; }
  const dir = await mkdtemp(join(tmpdir(), "abweb-config-actions-"));
  try {
    const [html, css] = await Promise.all([
      readFile("src-ts/plugins/abweb/public/index.html", "utf8"),
      readFile("src-ts/plugins/abweb/public/style.css", "utf8"),
    ]);
    const script = `<script>(() => {
      const dialog = document.getElementById('assistant-config-dialog');
      const form = document.getElementById('assistant-config-form');
      const save = document.getElementById('assistant-config-save');
      const cancel = document.getElementById('assistant-config-cancel');
      let submits = 0;
      form.addEventListener('submit', event => { event.preventDefault(); submits++; });
      dialog.showModal();
      save.click();
      const invalidSubmits = submits;
      document.getElementById('assistant-model-provider').append(new Option('测试模型', 'openai'));
      document.getElementById('assistant-timeout').value = '120000';
      dialog.scrollTop = dialog.scrollHeight;
      const bounds = dialog.getBoundingClientRect();
      const visible = [save, cancel].every(button => {
        const rect = button.getBoundingClientRect();
        return rect.top >= bounds.top && rect.bottom <= bounds.top + 140 && rect.bottom <= bounds.bottom && rect.left >= bounds.left && rect.right <= bounds.right;
      });
      save.click();
      document.body.append(Object.assign(document.createElement('pre'), { id: 'config-actions-result', textContent: JSON.stringify({ visible, invalidSubmits, submits, originalForm: save.form === form, cancelType: cancel.type }) }));
    })();</script>`;
    const page = join(dir, "config.html");
    await writeFile(page, html.replace('<link rel="stylesheet" href="/abweb/style.css">', `<style>${css}</style>`).replace('<script src="/abweb/app.js"></script>', script));
    const { stdout } = await run(browser, ["--headless=new", "--disable-gpu", "--disable-extensions", "--no-first-run", `--user-data-dir=${join(dir, "profile")}`, "--window-size=620,900", "--virtual-time-budget=2000", "--dump-dom", pathToFileURL(page).href], { timeout: 15000, maxBuffer: 1024 * 1024 });
    const output = stdout.match(/<pre id="config-actions-result">([^<]+)<\/pre>/);
    assert.ok(output, "浏览器应完成表单和滚动检查");
    const result = JSON.parse(output[1]);
    assert.equal(result.visible, true, "滚到底部仍应看到右上角保存和取消按钮");
    assert.equal(result.invalidSubmits, 0, "未填写必填项时不得绕过表单校验");
    assert.equal(result.originalForm, true, "保存按钮必须仍提交原配置表单");
    assert.equal(result.submits, 1, "合法输入仅提交一次");
    assert.equal(result.cancelType, "button", "取消不得提交表单");
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
});
