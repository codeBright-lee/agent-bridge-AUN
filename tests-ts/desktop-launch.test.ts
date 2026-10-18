import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findExecutableInTree, findWindowsExecutable, launchAndWait } from "../src-ts/plugins/desktop-launch";

test("桌面程序发现支持版本子目录和安装器子目录", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-launch-"));
  try {
    const qwen = join(root, "Program Files", "qwwork", "QwenWorkCN", "1.2.5", "QwenWorkCN.exe");
    const doubao = join(root, "Program Files", "doubao", "app", "Doubao.exe");
    await mkdir(join(root, "Program Files", "qwwork", "QwenWorkCN", "1.2.5"), { recursive: true });
    await mkdir(join(root, "Program Files", "doubao", "app"), { recursive: true });
    await writeFile(qwen, ""); await writeFile(doubao, "");
    assert.equal(await findExecutableInTree(root, "QwenWorkCN.exe", /qwen|qwwork/i, 5), qwen);
    assert.equal(await findExecutableInTree(root, "Doubao.exe", /doubao/i, 5), doubao);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("桌面程序发现优先选择较新的版本目录", async () => {
  const root = await mkdtemp(join(tmpdir(), "desktop-launch-versions-"));
  try {
    const oldPath = join(root, "Program Files", "QwenWorkCN", "1.2.5", "QwenWorkCN.exe");
    const middlePath = join(root, "Program Files", "QwenWorkCN", "1.2.10", "QwenWorkCN.exe");
    const newPath = join(root, "Program Files", "QwenWorkCN", "1.3.0-26101601", "QwenWorkCN.exe");
    await mkdir(join(root, "Program Files", "QwenWorkCN", "1.2.5"), { recursive: true });
    await mkdir(join(root, "Program Files", "QwenWorkCN", "1.2.10"), { recursive: true });
    await mkdir(join(root, "Program Files", "QwenWorkCN", "1.3.0-26101601"), { recursive: true });
    await writeFile(oldPath, ""); await writeFile(middlePath, ""); await writeFile(newPath, "");
    assert.equal(await findExecutableInTree(root, "QwenWorkCN.exe", /qwen|qwwork/i, 6), newPath);
    await rm(newPath);
    assert.equal(await findExecutableInTree(root, "QwenWorkCN.exe", /qwen|qwwork/i, 6), middlePath);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("千问配置版本路径在旧版保留或删除后均能发现新版，固定路径继续优先", async () => {
  const root = await mkdtemp(join(tmpdir(), "qwen-upgrade-"));
  try {
    const oldPath = join(root, "1.2.5-26090101", "QwenWorkCN.exe");
    const newPath = join(root, "1.2.10-26101601", "QwenWorkCN.exe");
    await mkdir(join(root, "1.2.5-26090101"));
    await mkdir(join(root, "1.2.10-26101601"));
    await writeFile(oldPath, ""); await writeFile(newPath, "");
    assert.equal(await findWindowsExecutable("QwenWorkCN.exe", oldPath), newPath);
    await rm(oldPath);
    assert.equal(await findWindowsExecutable("QwenWorkCN.exe", oldPath), newPath);
    const customPath = join(root, "QwenWorkCN.exe");
    await writeFile(customPath, "");
    assert.equal(await findWindowsExecutable("QwenWorkCN.exe", customPath), customPath);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("启动桌面程序后持续重试连接直至成功", async () => {
  let launches = 0, attempts = 0;
  const result = await launchAndWait("client.exe", ["--remote-debugging-port=9228"], async () => {
    attempts++;
    if (attempts < 3) throw new Error("ECONNREFUSED");
    return "connected";
  }, 1000, (_file, args) => { launches++; assert.deepEqual(args, ["--remote-debugging-port=9228"]); return { unref() {} }; });
  assert.equal(result, "connected");
  assert.equal(launches, 1);
  assert.equal(attempts, 3);
});
