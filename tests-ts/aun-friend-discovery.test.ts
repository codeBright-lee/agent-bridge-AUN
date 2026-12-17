import assert from "node:assert/strict";
import test from "node:test";
import { bridgeHelpReply } from "../src-ts/plugins/aun/bridge-help";

const help = { instructions: ["先读取实际目录"], commands: [{ command: "/abcall" }], bridgeAid: "bridge.agentid.cn", agents: [] };

test("Bridge 完整帮助告诉已有 AID 的客户端如何发现本机好友入口", () => {
  const result = JSON.parse(bridgeHelpReply("/abhelp --json", JSON.stringify(help)));
  assert.deepEqual(result.agents, []);
  assert.equal(result.aunFriends.discovery, "aba aun help friends");
  assert.match(result.aunFriends.localCli.invite, /friends invite <目标AID> --self <自身AID>/);
  assert.deepEqual(result.aunFriends.nativeTools, ["aun_friends", "aun_friend_invite", "aun_friend_status", "aun_friend_approve", "aun_friend_reject"]);
  assert.match(result.aunFriends.identity, /真实绑定/);
  assert.match(result.aunFriends.permission, /Owner/);
  assert.match(result.aunFriends.scope, /不能.*远程.*命令/);
});

test("好友发现只补充完整帮助，不改写目录、业务结果和默认短帮助", () => {
  const raw = JSON.stringify(help);
  for (const request of ["/ablist --json", "/abcall workbuddy 帮我解释 --json"]) {
    assert.equal(bridgeHelpReply(request, raw), raw);
  }
  const short = bridgeHelpReply("/abhelp", raw);
  assert.ok(short.length <= 240); assert.doesNotMatch(short, /friend_invite/);
  assert.equal(bridgeHelpReply("/abhelp --json", "普通正文"), "普通正文");
});
