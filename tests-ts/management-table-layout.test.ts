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

for (const plugin of ["abweb", "aun"]) {
  test(`${plugin} 的所有信息表格隔行底色交替，追加行后延续且不影响错误文字`, async t => {
    try { await access(browser); } catch { t.skip("未安装 Chrome，无法检查实际表格底色"); return; }
    const directory = await mkdtemp(join(tmpdir(), "management-table-colors-"));
    try {
      const source = `src-ts/plugins/${plugin}/public`;
      const [html, css] = await Promise.all([readFile(`${source}/index.html`, "utf8"), readFile(`${source}/style.css`, "utf8")]);
      const script = `<script>(() => {
        const tables = Array.from(document.querySelectorAll('tbody')).map(body => {
          body.replaceChildren();
          for (let index = 0; index < 4; index++) {
            const row = body.insertRow();
            row.insertCell().textContent = '第 ' + (index + 1) + ' 行';
            row.insertCell().textContent = '内容';
            if (index === 1) row.className = 'message-error';
          }
          const backgrounds = Array.from(body.rows).map(row => getComputedStyle(row).backgroundColor);
          return { id: body.id, backgrounds, errorColor: getComputedStyle(body.rows[1].cells[1]).color };
        });
        document.body.append(Object.assign(document.createElement('pre'), { id: 'table-colors', textContent: JSON.stringify(tables) }));
      })();</script>`;
      const page = join(directory, "colors.html");
      await writeFile(page, html.replace(/<link rel="stylesheet"[^>]+>/, `<style>${css}</style>`).replace(/<script src="[^"]+"><\/script>/, script));
      const { stdout } = await run(browser, ["--headless=new", "--disable-gpu", "--disable-extensions", "--no-first-run", `--user-data-dir=${join(directory, "profile")}`, "--virtual-time-budget=1000", "--dump-dom", pathToFileURL(page).href], { timeout: 15000, maxBuffer: 1024 * 1024 });
      const output = stdout.match(/<pre id="table-colors">([^<]+)<\/pre>/);
      assert.ok(output, "应取得实际 CSS 计算结果");
      const tables: Array<{ id: string; backgrounds: string[]; errorColor: string }> = JSON.parse(output[1]);
      const required = plugin === "abweb" ? ["versions", "sessions", "messages", "logs"] : ["manager-identities", "identities"];
      for (const id of required) assert.ok(tables.some(table => table.id === id), `${id} 应参与隔行底色验收`);
      for (const table of tables) {
        assert.notEqual(table.backgrounds[0], table.backgrounds[1], `${table.id} 相邻行应有不同底色`);
        assert.deepEqual(table.backgrounds.slice(0, 2), table.backgrounds.slice(2), `${table.id} 追加行后继续交替`);
        assert.ok(table.backgrounds.every(color => color !== "rgba(0, 0, 0, 0)"), `${table.id} 应有明确的行底色`);
        if (plugin === "abweb") assert.equal(table.errorColor, "rgb(168, 52, 39)", "通信错误文字仍保持红色");
      }
    } finally { await rm(directory, { recursive: true, force: true, maxRetries: 5 }); }
  });
}

test("AUN 身份次级标签只显示选中表格，键盘可切换且保留创建草稿", async t => {
  try { await access(browser); } catch { t.skip("未安装 Chrome，无法检查实际标签布局"); return; }
  const directory = await mkdtemp(join(tmpdir(), "aun-identity-tabs-"));
  try {
    const [html, css, app] = await Promise.all(["index.html", "style.css", "app.js"].map(file => readFile(`src-ts/plugins/aun/public/${file}`, "utf8")));
    const fixture = `<script>
      const failures = [];
      window.addEventListener('error', event => failures.push(event.message));
      window.fetch = async path => ({ ok: true, json: async () => path.endsWith('/identities')
        ? { groups: { muAgentBridge: ['desktop.agentid.cn', 'manager.agentid.cn'] }, bindings: { 'manager.agentid.cn': 'manager', 'desktop.agentid.cn': 'dsh' } }
        : path === '/api/plugins' ? { plugins: [{ id: 'manager', type: 'agent', status: 'ready' }, { id: 'dsh', type: 'agent', status: 'ready' }] } : {} });
    </script>`;
    const verify = `<script>setTimeout(() => {
      const manager = document.getElementById('manager-tab');
      const desktop = document.getElementById('desktop-tab');
      const managerPanel = document.getElementById('manager-panel');
      const desktopPanel = document.getElementById('desktop-panel');
      const initial = { manager: managerPanel.checkVisibility(), desktop: desktopPanel.checkVisibility(), managerAid: document.querySelector('#manager-identities tr td').textContent };
      const input = document.querySelector('#create-form input[name="aid"]'); input.value = '未保存草稿';
      manager.focus(); manager.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      const switched = { manager: managerPanel.checkVisibility(), desktop: desktopPanel.checkVisibility(), selected: desktop.getAttribute('aria-selected'), focused: document.activeElement.id };
      desktop.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      const restored = managerPanel.checkVisibility() && !desktopPanel.checkVisibility() && input.value === '未保存草稿';
      document.body.append(Object.assign(document.createElement('pre'), { id: 'identity-tabs-result', textContent: JSON.stringify({ initial, switched, restored, configMissing: !document.getElementById('config-form'), failures }) }));
    }, 100);</script>`;
    const page = join(directory, "tabs.html");
    await writeFile(page, html.replace(/<link rel="stylesheet"[^>]+>/, `<style>${css}</style>`).replace(/<script src="[^"]+"><\/script>/, fixture + `<script>${app}</script>` + verify));
    const { stdout } = await run(browser, ["--headless=new", "--disable-gpu", "--disable-extensions", "--no-first-run", `--user-data-dir=${join(directory, "profile")}`, "--window-size=390,844", "--virtual-time-budget=1500", "--dump-dom", pathToFileURL(page).href], { timeout: 15000, maxBuffer: 1024 * 1024 });
    const output = stdout.match(/<pre id="identity-tabs-result">([^<]+)<\/pre>/);
    assert.ok(output, "浏览器应完成身份标签切换");
    const result = JSON.parse(output[1]);
    assert.deepEqual(result.initial, { manager: true, desktop: false, managerAid: "manager.agentid.cn" });
    assert.deepEqual(result.switched, { manager: false, desktop: true, selected: "true", focused: "desktop-tab" });
    assert.equal(result.restored, true);
    assert.equal(result.configMissing, true);
    assert.deepEqual(result.failures, []);
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 5 }); }
});
