import assert from "node:assert/strict";
import test from "node:test";
import { compareDesktopVersion, classifyLayoutVersion, nextLayoutRetry, parseLayoutProfile, selectLayoutCandidates, sha256, type LayoutIndex, type LayoutRetry } from "../src-ts/desktop-layouts/profile";
import { buildControlProbeExpression, buildControlSelector } from "../src-ts/desktop-layouts/controls";

const publisher = "lihui7.agentid.cn";
const identity = { pluginId: "qwenwork" as const, desktopVersion: "2.1.0-26111801", platform: "win32" as const, channel: "stable", language: "zh-CN" };
const control = { attributes: { "data-voice-input-target": "chat-input", role: "textbox", contenteditable: "true" }, classTokens: ["chat-input-editor-text"] };

function profile(overrides: Record<string, unknown> = {}): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ schema: "agent-bridge.desktop-layout.v1", publisher_aid: publisher, identity, revision: 1, min_plugin_version: "1.0.0", controls: { input: control }, ...overrides }));
}

test("严格解析千问布局 profile 并拒绝未知字段、发布者和控件", () => {
  const parsed = parseLayoutProfile(profile(), publisher);
  assert.equal(parsed.identity.desktopVersion, identity.desktopVersion);
  assert.throws(() => parseLayoutProfile(profile({ extra: true }), publisher), /格式无效/);
  assert.throws(() => parseLayoutProfile(profile(), "other.agentid.cn"), /发布者 AID/);
  assert.throws(() => parseLayoutProfile(profile({ controls: { "workbuddy-session": control } }), publisher), /未授权/);
  assert.throws(() => parseLayoutProfile(profile({ controls: { input: { ...control, attributes: { onclick: "alert(1)" } } } }), publisher), /格式无效|白名单/);
});

test("版本比较保留千问完整构建号且识别十进制补丁顺序", () => {
  assert.equal(compareDesktopVersion("qwenwork", "2.1.0-26111801", "2.1.0-26111802"), -1);
  assert.equal(compareDesktopVersion("qwenwork", "2.1.0-26111801", "2.1.0"), undefined);
  assert.equal(compareDesktopVersion("workbuddy", "2.0.9", "2.0.10"), -1);
  assert.equal(compareDesktopVersion("workbuddy", "not-a-version", "2.0.10"), undefined);
});

test("没有精确版本先判断兼容，网络失败不提示升级", () => {
  const common = { current: "2.1.1", latest: "2.1.0", exactFound: false, indexAvailable: true, compare: (a: string, b: string) => compareDesktopVersion("qwenwork", a, b) };
  assert.equal(classifyLayoutVersion({ ...common, compatible: true }), "compatible");
  assert.equal(classifyLayoutVersion({ ...common, compatible: false }), "adaptation-pending");
  assert.equal(classifyLayoutVersion({ ...common, current: "2.0.2", compatible: false }), "upgrade-required");
  assert.equal(classifyLayoutVersion({ ...common, compatible: false, indexAvailable: false }), "sync-pending");
  assert.equal(classifyLayoutVersion({ ...common, current: "2.1.0", exactFound: true, compatible: false }), "unconfirmed");
});

test("候选只来自同插件和环境，最多三个且优先精确或已成功哈希", () => {
  const entries = [1, 2, 3, 4].map((revision, index) => ({ identity: { ...identity, desktopVersion: index === 0 ? identity.desktopVersion : `2.0.${index}-2611180${index}` }, path: `/qwenwork/${index === 0 ? identity.desktopVersion : `2.0.${index}-2611180${index}`}/r${revision}/layout.json`, revision, sha256: `${String(revision).repeat(64)}`.slice(0, 64), size_bytes: 10, min_plugin_version: "1.0.0", status: "published" as const, compatible_versions: index === 2 ? [identity.desktopVersion] : [] }));
  const index: LayoutIndex = { schema: "agent-bridge.desktop-layout-index.v1", publisher_aid: publisher, revision: 1, entries: [...entries, { ...entries[0], identity: { ...entries[0].identity, channel: "beta" }, path: "/qwenwork/2.1.0-26111801/r9/layout.json", revision: 9, sha256: "a".repeat(64) }], policies: [] };
  const result = selectLayoutCandidates({ identity, index, previouslySuccessfulHashes: [entries[1].sha256] });
  assert.equal(result.length, 3);
  assert.equal(result[0].sha256, entries[0].sha256);
  assert.ok(!result.some(item => item.identity.channel === "beta"));
});

test("控件查询只定位元素并正确转义值", () => {
  const descriptor = { attributes: { "aria-label": '发送"消息' }, classTokens: ["composer"] };
  const selector = buildControlSelector(descriptor);
  assert.match(selector, /aria-label=/);
  const expression = buildControlProbeExpression(descriptor);
  assert.match(expression, /querySelectorAll/);
  assert.doesNotMatch(expression, /click|dispatchEvent|innerText|value\s*=/);
  assert.equal(sha256(new TextEncoder().encode("x")).length, 64);
});

test("同步重试遵循指数退避且不能超过固定预算", () => {
  const state: LayoutRetry = { firstFailureAt: 0, deadlineAt: 3_600_000, nextAttemptAt: 0, attempts: 1, lastCode: "RATE_LIMITED" };
  assert.equal(nextLayoutRetry(state, 0, 0.5), 2_000);
  assert.equal(Number.isSafeInteger(nextLayoutRetry(state, 1000, 0.1234567)), true);
  assert.equal(nextLayoutRetry(state, 3_599_000, 0.5, 5_000), undefined);
  assert.equal(nextLayoutRetry(state, 3_600_000, 0.5), undefined);
  assert.equal(state.deadlineAt, 3_600_000);
});



test("UIA 与 CDP 布局属性按传输方式隔离，飞书描述通过统一 schema", () => {
  const controls = { input: { attributes: { "uia-class-name": "ProseMirror", "uia-control-type": "Edit" } } };
  const bytes = profile({ identity: { ...identity, pluginId: "feishu-desktop" }, controls });
  assert.equal(parseLayoutProfile(bytes, publisher).identity.pluginId, "feishu-desktop");
  assert.throws(() => parseLayoutProfile(profile({ controls }), publisher), /传输方式/);
  assert.throws(() => parseLayoutProfile(profile({ identity: { ...identity, pluginId: "feishu-desktop" } }), publisher), /传输方式/);
});
