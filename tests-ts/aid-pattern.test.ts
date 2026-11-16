import test from "node:test";
import assert from "node:assert/strict";
import { AID_PATTERN, isValidAid } from "../src-ts/aid-pattern.js";

/**
 * EvolCore 的权威规则（`src/event-center/validation.ts` 的 `AID_PATTERN`）。
 * 两边必须逐字符一致，否则同一个 AID 会在 bridge 可创建、在 EvolCore 却被判非法。
 */
const EVOLCORE_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/;

const accept = [
  "a.b.cn",
  "a1.agentid.cn",
  "workbuddy246.agentid.cn",
  "dbao-bridge-owner.agentid.cn",
  "1.2.cn",
  "x.y.agentid.pub",
  "new.agentid",
];

const reject = [
  "dbao_bridge_owner.agentid.cn",
  "dev_peer.agentid.cn",
  "new_.agentid.cn",
  "_new.agentid.cn",
  "New.agentid.cn",
  "a..b.cn",
  "a-.b.cn",
  "-a.b.cn",
  "a.b",
  "a..",
  "a.b.CN",
  "a.b.c",
  "a.c",
  "a b.cn",
];

test("AID 校验接受与 EvolCore 一致的小写连字符形态", () => {
  for (const aid of accept) {
    assert.equal(AID_PATTERN.test(aid), true, `${aid} 应当合法`);
    assert.equal(isValidAid(aid), true, `${aid} 应当合法`);
  }
});

test("AID 校验拒绝下划线、大写和畸形标签，与 EvolCore 表现一致", () => {
  for (const aid of reject) {
    assert.equal(AID_PATTERN.test(aid), false, `${aid} 应当被拒绝`);
    assert.equal(isValidAid(aid), false, `${aid} 应当被拒绝`);
  }
});

test("AID 校验对任意输入与 EvolCore 规则逐项一致", () => {
  const samples = [...accept, ...reject, "", ".", "a.b.c.cn", "0.0.00", "a-b.c-d.ef", "A.B.CD"];
  for (const aid of samples) {
    assert.equal(AID_PATTERN.test(aid), EVOLCORE_PATTERN.test(aid), `与 EvolCore 判定不一致：${aid}`);
  }
});

test("AID 校验拒绝非字符串输入", () => {
  for (const value of [undefined, null, 42, {}, ["a.b.cn"]]) assert.equal(isValidAid(value), false);
});
