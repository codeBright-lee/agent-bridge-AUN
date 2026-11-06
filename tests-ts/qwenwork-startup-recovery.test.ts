import assert from "node:assert/strict";
import test from "node:test";
import { QwenworkPlugin } from "../src-ts/plugins/qwenwork";

test("首次启动未就绪后保留定时恢复，成功后只提交一次任务", async () => {
  let available = false;
  let connected = false;
  let sends = 0;
  let restarts = 0;
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 10,
    restartDesktop: async () => { restarts++; if (!available) throw new Error("暂时无法启动"); },
    client: { connect: async () => { if (!available) throw new Error("ECONNREFUSED"); connected = true; },
      close() { connected = false; }, connected: () => connected, direct: async () => { sends++; return "完成"; }, send: async () => undefined },
  });
  try {
    await plugin.activate({ config: {}, dataDir: "." });
    assert.notEqual((await plugin.health()).status, "ready");
    available = true;
    for (let index = 0; index < 100 && (await plugin.health()).status !== "ready"; index++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await plugin.health()).status, "ready");
    assert.ok(restarts >= 1);
    assert.equal(sends, 0);
    assert.deepEqual(await plugin.handle({ task: "恢复验证" }), { text: "完成" });
    assert.equal(sends, 1);
  } finally { await plugin.deactivate("stop"); }
});

test("socket 重连失败时重启桌面，禁止自动启动时保留原错误", async () => {
  for (const autoStart of [true, false]) {
    let connected = true;
    let attempts = 0;
    let restarts = 0;
    const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000,
      restartDesktop: async () => { restarts++; },
      client: { connect: async () => { if (++attempts === 2) throw new Error("ECONNREFUSED"); connected = true; },
        close() { connected = false; }, connected: () => connected, direct: async () => "完成", send: async () => undefined },
    });
    await plugin.activate({ config: { autoStart }, dataDir: "." });
    try {
      connected = false;
      await (plugin as any).recover();
      assert.equal(restarts, autoStart ? 1 : 0);
      assert.equal((await plugin.health()).status, autoStart ? "ready" : "failed");
      assert.equal(attempts, autoStart ? 3 : 2);
    } finally { await plugin.deactivate("stop"); }
  }
});

test("停用等待中的重连不再启动桌面", async () => {
  let connected = true;
  let rejectConnect!: (error: Error) => void;
  let restarts = 0;
  const plugin = new QwenworkPlugin({ httpPort: 0, healthIntervalMs: 60_000,
    restartDesktop: async () => { restarts++; },
    client: { connect: async () => { if (!connected) await new Promise<void>((_resolve, reject) => { rejectConnect = reject; }); },
      close() {}, connected: () => connected, direct: async () => "完成", send: async () => undefined },
  });
  await plugin.activate({ config: {}, dataDir: "." });
  connected = false;
  const recovery = (plugin as any).recover();
  const stopped = plugin.deactivate("stop");
  rejectConnect(new Error("ECONNREFUSED"));
  await Promise.all([recovery, stopped]);
  assert.equal(restarts, 0);
  assert.equal((await plugin.health()).status, "stopped");
});
