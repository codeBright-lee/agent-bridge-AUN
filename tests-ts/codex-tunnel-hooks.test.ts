import assert from "node:assert/strict";
import test from "node:test";
import { prepareStartupHooksReview } from "../src-ts/plugins/codex-tunnel/startup-hooks";

const cwd = "/workspace/project";
const entry = (hooks: unknown[], extra: Record<string, unknown> = {}) => ({ cwd, hooks, warnings: [], errors: [], ...extra });
const hook = (key: string, trustStatus: string, currentHash: string) => ({ key, trustStatus, currentHash });

test("Codex 启动前按信任全部选项仅批准当前目录待审核 Hook，并确认写入结果", async () => {
  const calls: Array<{ method: string; params: any }> = [];
  const pages = [
    entry([hook("first", "modified", "sha256:first"), hook("second", "untrusted", "sha256:second"), hook("trusted", "trusted", "sha256:old")]),
    entry([hook("first", "trusted", "sha256:first"), hook("second", "trusted", "sha256:second"), hook("trusted", "trusted", "sha256:old")]),
  ];
  const count = await prepareStartupHooksReview(cwd, async (method, params) => {
    calls.push({ method, params });
    if (method === "hooks/list") return { data: [pages.shift()] };
    return { status: "ok" };
  });

  assert.equal(count, 2);
  assert.deepEqual(calls.map(call => call.method), ["hooks/list", "config/batchWrite", "hooks/list"]);
  assert.deepEqual(calls[1].params, {
    edits: [{ keyPath: "hooks.state", value: {
      first: { trusted_hash: "sha256:first" },
      second: { trusted_hash: "sha256:second" },
    }, mergeStrategy: "upsert" }],
    reloadUserConfig: true,
  });
});

test("已信任工作目录无需改写配置", async () => {
  const calls: string[] = [];
  const count = await prepareStartupHooksReview(cwd, async method => {
    calls.push(method);
    return { data: [entry([hook("trusted", "trusted", "sha256:trusted")])] };
  });
  assert.equal(count, 0);
  assert.deepEqual(calls, ["hooks/list"]);
});

test("Hook 清单有警告或错误时不批准，并把可选项返回给 AUN", async () => {
  for (const extra of [{ warnings: ["无法读取额外 Hook"] }, { errors: [{ path: "hooks.json", message: "解析失败" }] }]) {
    const calls: string[] = [];
    await assert.rejects(prepareStartupHooksReview(cwd, async method => {
      calls.push(method);
      return { data: [entry([hook("pending", "modified", "sha256:pending")], extra)] };
    }), error => {
      assert.equal((error as NodeJS.ErrnoException).code, "CODEX_HOOK_REVIEW_REQUIRED");
      assert.match((error as Error).message, /1\. 检查 Hooks/);
      assert.match((error as Error).message, /2\. 信任全部并继续/);
      assert.match((error as Error).message, /3\. 不信任继续（Hooks 不运行）/);
      return true;
    });
    assert.deepEqual(calls, ["hooks/list"]);
  }
});

test("工作目录不匹配或信任状态未能验证时拒绝继续", async () => {
  await assert.rejects(prepareStartupHooksReview(cwd, async () => ({ data: [entry([hook("pending", "modified", "sha256:pending")], { cwd: "/workspace/other" })] })), /目录/);
  await assert.rejects(prepareStartupHooksReview(cwd, async method => {
    if (method === "config/batchWrite") return { status: "ok" };
    return { data: [entry([hook("pending", "untrusted", "sha256:pending")])] };
  }), error => {
    assert.equal((error as NodeJS.ErrnoException).code, "CODEX_HOOK_REVIEW_REQUIRED");
    assert.match((error as Error).message, /未能确认/);
    return true;
  });
});


test("未知状态或重复 Hook 标识不写配置", async () => {
  for (const hooks of [
    [hook("unknown", "newState", "hash")],
    [hook("same", "modified", "one"), hook("same", "modified", "two")],
  ]) {
    const calls: string[] = [];
    await assert.rejects(prepareStartupHooksReview(cwd, async method => {
      calls.push(method); return { data: [entry(hooks)] };
    }), /CODEX_HOOK_REVIEW_REQUIRED/);
    assert.deepEqual(calls, ["hooks/list"]);
  }
});

test("信任写入后逐项核对原内容哈希，消失或变更都不宣称成功", async () => {
  for (const verified of [[], [hook("pending", "trusted", "changed")]]) {
    let reads = 0;
    await assert.rejects(prepareStartupHooksReview(cwd, async method => {
      if (method === "config/batchWrite") return {};
      return { data: [entry(++reads === 1 ? [hook("pending", "modified", "original")] : verified)] };
    }), /CODEX_HOOK_REVIEW_REQUIRED/);
  }
});

test("旧版未实现 hooks/list 时保持原有启动行为，其它 RPC 错误必须回传", async () => {
  assert.equal(await prepareStartupHooksReview(cwd, async () => {
    throw Object.assign(new Error("Method not found"), { code: "CODEX_RPC_-32601" });
  }), 0);
  await assert.rejects(prepareStartupHooksReview(cwd, async () => {
    throw Object.assign(new Error("Server overloaded"), { code: "CODEX_RPC_-32001" });
  }), /CODEX_HOOK_REVIEW_REQUIRED/);
});
