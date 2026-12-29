import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { desktopRecoveryFile, recoverDesktop } from "../installer/node/desktop-recovery";

test("没有恢复记录时由后台启动标准安装的托盘桌面", async () => {
  const root = await mkdtemp(join(tmpdir(), "ab-desktop-start-"));
  try {
    const executable = join(root, "desktop", "agent-bridge-desktop.exe");
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(executable, "测试文件");
    const launches: Array<[string, string | undefined]> = [];
    await recoverDesktop(root, root, "", async () => { throw new Error("没有恢复记录时不检查旧 PID"); },
      async (file, token) => { launches.push([file, token]); });
    assert.deepEqual(launches, [[executable, undefined]]);
    await rm(executable);
    await recoverDesktop(root, root, "", async () => { throw new Error("没有恢复记录时不检查旧 PID"); },
      async (file, token) => { launches.push([file, token]); });
    assert.equal(launches.length, 1, "没有桌面载荷时保持后台可用且不启动空进程");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("后台只恢复同一登录会话中已异常退出的桌面", async t => {
  const root = await mkdtemp(join(tmpdir(), "ab-desktop-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "desktop", "agent-bridge-desktop.exe");
  const marker = desktopRecoveryFile(root, root, "");
  await mkdir(dirname(executable), { recursive: true });
  await mkdir(dirname(marker), { recursive: true });
  await writeFile(executable, "测试文件");
  const record = { pid: 123, started: "134000000000000000", session: 2, executable, token: "a".repeat(32) };
  let inspection = { session: 2, started: record.started };
  let duringCheck: (() => Promise<void>) | undefined;
  const launches: Array<[string, string | undefined]> = [];
  const recover = () => recoverDesktop(root, root, "", async pid => {
    assert.equal(pid, record.pid);
    await duringCheck?.();
    return inspection;
  }, async (file, token) => { launches.push([file, token]); });

  await writeFile(marker, JSON.stringify(record));
  await recover();
  inspection = { session: 3, started: "" };
  await recover();
  inspection.session = 0;
  await recover();
  assert.deepEqual(launches, []);

  inspection = { session: 2, started: "134000000000000001" };
  await recover();
  assert.deepEqual(launches, [[executable, record.token]], "PID 已被另一个进程复用");

  duringCheck = () => rm(marker);
  await recover();
  assert.equal(launches.length, 1, "检查期间主动退出，保持关闭");
  duringCheck = undefined;
  await writeFile(marker, JSON.stringify({ ...record, executable: join(dirname(root), "agent-bridge-desktop.exe") }));
  await recover();
  assert.equal(launches.length, 1, "跨安装目录的执行文件不得启动");

  const updated = join(dirname(marker), "versions", "1.0.182", "agent-bridge-desktop.exe");
  await mkdir(dirname(updated), { recursive: true });
  await writeFile(updated, "已更新的测试文件");
  await writeFile(marker, JSON.stringify({ ...record, executable: updated }));
  await recover();
  assert.deepEqual(launches.at(-1), [updated, record.token], "自更新目录中的当前桌面也可恢复");
  assert.notEqual(desktopRecoveryFile(root, root, "隔离状态"), marker);
});
