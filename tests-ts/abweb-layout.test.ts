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

for (const [width, height] of [[1920, 1100], [1280, 900], [620, 1100], [390, 844]]) {
  test(`ABWeb 首页通道在 ${width}×${height} 窗口填满剩余高度且可独立折叠`, async (t) => {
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
          const channels = document.getElementById('channels-panel');
          const settings = document.getElementById('settings-panel');
          const results = [];
          for (let i = 0; i < 3; i++) {
            settings.hidden = false; channels.hidden = true;
            channels.hidden = false; settings.hidden = true;
            const rect = frame.getBoundingClientRect();
            results.push({ top: rect.top, bottom: rect.bottom, height: rect.height, viewport: innerHeight });
          }
          document.getElementById('channel-settings').open = false;
          const hidden = !frame.checkVisibility();
          document.body.append(Object.assign(document.createElement('pre'), { id: 'layout-results', textContent: JSON.stringify({ results, hidden, overflow: document.documentElement.scrollWidth > innerWidth }) }));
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
      assert.ok(output, "浏览器应完成切换页面后的布局测量");
      const { results, hidden, overflow } = JSON.parse(output[1]);
      for (const result of results) {
        assert.ok(result.height >= 430, `通道至少保留 430px 可滚动高度：${JSON.stringify(result)}`);
        if (result.viewport - result.top >= 430) {
          assert.ok(result.bottom >= result.viewport - 50 && result.bottom <= result.viewport, `折叠后通道应延伸到视口下沿：${JSON.stringify(result)}`);
        }
      }
      assert.equal(hidden, true, "关闭通道设置时 iframe 应随之隐藏");
      assert.equal(overflow, false, "窄屏下标签应换行，页面不得横向溢出");
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  });
}

test("首页优先 AUN，五个标签独立切换，返回通道保留表单且刷新保留手选通道", async (t) => {
  try { await access(browser); } catch { t.skip("未安装 Chrome；可通过 ABWEB_TEST_BROWSER 指定浏览器执行布局验收"); return; }
  const dir = await mkdtemp(join(tmpdir(), "abweb-tabs-"));
  try {
    const [html, css, app] = await Promise.all([
      readFile("src-ts/plugins/abweb/public/index.html", "utf8"),
      readFile("src-ts/plugins/abweb/public/style.css", "utf8"),
      readFile("src-ts/plugins/abweb/public/app.js", "utf8"),
    ]);
    const fixture = `<script>
      const failures = [];
      window.addEventListener('error', event => failures.push(event.message));
      localStorage.setItem('mab-login-token', '测试登录');
      localStorage.setItem('mab-login-expires-at', String(Date.now() + 60000));
      const calls = [];
      window.fetch = async (path, init) => {
        calls.push({ path, method: init.method });
        const values = {
          '/api/health': { plugins: 2 },
          '/api/plugins': { plugins: ['feishu', 'aun'].map(id => ({ id, displayName: id.toUpperCase(), type: 'channel', status: 'ready', version: '1.0.0', path: id, manifest: { managementPage: 'about:blank?' + id } })) },
          '/api/versions': { core: { packageName: 'agent-bridge-aun', currentVersion: '1.0.101', latestVersion: '1.0.101', state: 'latest', latestPublishedAt: '2026-11-24T00:00:00Z' } },
          '/api/update-policy': { mode: 'manual' },
          '/api/sessions?page=1&pageSize=50': { sessions: [{ source: 'aun', agentPlugin: 'codex-cli', sessionId: '测试会话', updatedAt: Date.now() }], page: 1, pageSize: 50, total: 1, hasNext: false },
          '/api/logs?page=1&pageSize=100&level=all': { logs: [], total: 0, page: 1, pageSize: 100 },
        };
        return { ok: true, status: 200, json: async () => values[path] || {} };
      };
    </script>`;
    const verify = `<script>setTimeout(async () => {
      const tabs = Array.from(document.querySelectorAll('nav[aria-label="管理视图"] > button'));
      const panels = () => Array.from(document.querySelectorAll('main > [role="tabpanel"]')).filter(panel => !panel.hidden).map(panel => panel.id);
      const initial = { selected: tabs.filter(tab => tab.getAttribute('aria-selected') === 'true').map(tab => tab.id), panels: panels(), channel: document.querySelector('#channel-tabs button[aria-selected="true"]').textContent };
      const frame = document.querySelector('.channel-frame');
      const draft = frame.contentDocument.createElement('input'); draft.value = '未保存草稿'; frame.contentDocument.body.append(draft);
      const snapshots = tabs.map(tab => { tab.click(); return { tab: tab.id, panels: panels(), selected: tabs.filter(item => item.getAttribute('aria-selected') === 'true').length }; });
      document.getElementById('channels-tab').click();
      const retained = document.querySelector('.channel-frame') === frame && draft.isConnected && draft.value === '未保存草稿';
      document.querySelector('#channel-tabs button:last-child').click();
      const selectedFrame = document.querySelector('.channel-frame');
      document.getElementById('refresh').click();
      await new Promise(resolve => setTimeout(resolve, 0));
      const refreshRetained = document.querySelector('.channel-frame') === selectedFrame && selectedFrame.getAttribute('src') === 'about:blank?feishu';
      document.getElementById('information-tab').click();
      const information = { versions: document.querySelector('#versions').closest('[role="tabpanel"]').id, sessions: document.querySelector('#sessions').closest('[role="tabpanel"]').id, columns: document.querySelector('#versions tr').children.length, rows: document.querySelector('#sessions').rows.length };
      document.body.append(Object.assign(document.createElement('pre'), { id: 'tabs-result', textContent: JSON.stringify({ initial, snapshots, retained, refreshRetained, information, failures, mutations: calls.filter(call => call.method !== 'GET') }) }));
    }, 100);</script>`;
    const page = join(dir, "tabs.html");
    await writeFile(page, html.replace('<link rel="stylesheet" href="/abweb/style.css">', `<style>${css}</style>`).replace('<script src="/abweb/app.js"></script>', fixture + `<script>${app}</script>` + verify));
    const { stdout } = await run(browser, ["--headless=new", "--disable-gpu", "--disable-extensions", "--no-first-run", `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=2000", "--dump-dom", pathToFileURL(page).href], { timeout: 15000, maxBuffer: 1024 * 1024 });
    const output = stdout.match(/<pre id="tabs-result">([^<]+)<\/pre>/);
    assert.ok(output, "浏览器应完成全部标签与通道切换");
    const result = JSON.parse(output[1]);
    assert.deepEqual(result.initial, { selected: ["channels-tab"], panels: ["channels-panel"], channel: "AUN" });
    assert.deepEqual(result.snapshots.map((item: any) => item.panels), [["channels-panel"], ["settings-panel"], ["information-panel"], ["messages-panel"], ["logs-panel"]]);
    assert.ok(result.snapshots.every((item: any) => item.selected === 1));
    assert.equal(result.retained, true, "返回通道设置不能重建 iframe 或丢失草稿");
    assert.equal(result.refreshRetained, true, "手选飞书后刷新不能跳回 AUN");
    assert.deepEqual(result.information, { versions: "information-panel", sessions: "information-panel", columns: 6, rows: 1 });
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.mutations, []);
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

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
