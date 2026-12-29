import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api } from "../installer/node/common";
import { paths } from "../installer/node/common";
import { DesktopChat } from "../installer/node/desktop-chat";

const self = "manager.agentid.cn", threadId = "thread-1794473502578-6332-0e1d";
for (const binding of ["doubao", "dsh"]) test(`${binding} 桌面目录仅查询指定 Agent，导入保留重复原文，身份改变不采用历史`, async () => {
  const peer = `${binding}.agentid.cn`;
  const root = await mkdtemp(join(tmpdir(), "desktop-native-history-"));
  try {
    const calls: string[][] = [];
    let bindingTime = "d1", invalidate = false, historyUnavailable = false;
    const api: Api = {
      request: async <T>() => ({ bindings: { [self]: "manager", [peer]: binding, "other.agentid.cn": "workbuddy" }, bindingTimes: { [self]: "m1", [peer]: bindingTime } }) as T,
      command: async <T>(argv: string[]) => {
        calls.push(argv);
        if (argv[0] === "desktop-history") {
          assert.equal(argv[2], self); assert.equal(argv[3], peer);
          if (argv[1] === "list") return { data: { sessions: [{ id: "old-native", title: "昨天", threadId }] } } as T;
          if (historyUnavailable) throw new Error("会话已离开当前桌面目录");
          if (invalidate) bindingTime = "d2";
          return { data: { sessionId: "old-native", peer, threadId, session: { id: "old-native", title: "昨天" },
            turns: [{ role: "user", text: "再来一遍" }, { role: "assistant", text: "好" }, { role: "user", text: "再来一遍" }],
            complete: false, missingReasons: ["仅已加载内容"] } } as T;
        }
        if (argv[0] === "thread" && argv[1] === "list") return { data: { threads: [] } } as T;
        if (argv[0] === "thread" && argv[1] === "history") return { data: { threadId, peer, messages: [{ msgId: "new", from: self, to: peer, content: "再来一遍", timestamp: Date.now() }] } } as T;
        throw new Error("不应创建或发送：" + argv.join(" "));
      },
    };
    const chat = new DesktopChat(api, paths(join(root, "install"), { USERPROFILE: root, LOCALAPPDATA: join(root, "Local"), TMPDIR: root }));
    const directory = await chat.run("chat-list", { peerAid: peer, nativeHistory: true });
    assert.equal(directory.agents.length, 1);
    assert.equal(directory.agents[0].threads[0].nativeSessionId, "old-native");
    assert.equal(directory.agents[0].threads[0].updatedAt, undefined);
    assert.equal(calls.some(call => call[1] === "read"), false);
    await chat.run("chat-import", { peerAid: peer, threadId, nativeSessionId: "old-native" });
    const read = await chat.run("chat-read", { peerAid: peer, threadId });
    assert.deepEqual(read.messages.map((message: any) => message.text), ["再来一遍", "好", "再来一遍", "桌面历史仅包含当前可读取内容。仅已加载内容", "再来一遍"]);
    historyUnavailable = true;
    await chat.run("chat-import", { peerAid: peer, threadId, nativeSessionId: "old-native" });
    await assert.rejects(chat.run("chat-import", { peerAid: peer, threadId, nativeSessionId: "other-native" }), /离开/);
    await assert.rejects(chat.run("chat-import", { peerAid: peer, threadId, nativeSessionId: "other-native" }), /不一致|离开/);
    invalidate = true;
    bindingTime = "d2";
    await assert.rejects(chat.run("chat-import", { peerAid: peer, threadId, nativeSessionId: "old-native" }), /关联/);
    await assert.rejects(chat.run("chat-read", { peerAid: peer, threadId }), /关联/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
