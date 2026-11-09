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
