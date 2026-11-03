import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { ControlServer } from "../src-ts/control-server";
import { managementSession } from "../src-ts/plugin-http-auth";

test("管理会话隔离本机浏览器和配对用户，不能使用自报身份", async () => {
  const sessions: Array<{ id: string; expiresAt: number } | undefined> = [];
  const manager = { dispatchHttp: async (request: any, response: any) => {
    sessions.push(managementSession(request)); response.end(); return true;
  } } as any;
  const server = new ControlServer({ manager });
  const send = async (headers: Record<string, string> = {}, remoteAddress = "127.0.0.1") => {
    const responseHeaders: Record<string, string> = {};
    const request = { method: "GET", url: "/api/plugins/aun/abilities", headers, socket: { remoteAddress } };
    await (server as any).handle(request, { setHeader(name: string, value: string) { responseHeaders[name] = value; }, end() {} });
    assert.equal(managementSession(request as any), undefined);
    return responseHeaders;
  };
  const first = await send({ "x-management-session": "伪造身份" });
  const firstSession = sessions.at(-1)!;
  assert.ok(firstSession.id && firstSession.id !== "伪造身份");
  assert.match(first["set-cookie"], /HttpOnly; SameSite=Strict/);
  await send({ cookie: first["set-cookie"].split(";")[0] });
  assert.deepEqual(sessions.at(-1), firstSession);
  await send();
  assert.notEqual(sessions.at(-1)?.id, firstSession.id);
  await send({ cookie: first["set-cookie"].split(";")[0] }, "192.168.31.246");
  assert.equal(sessions.at(-1), undefined);
  const token = "配对令牌";
  const hash = createHash("sha256").update(token).digest("hex");
  const expiresAt = Date.now() + 60_000;
  (server as any).pairedTokens.set(hash, expiresAt);
  await send({ authorization: `Bearer ${token}` }, "192.168.31.246");
  assert.deepEqual(sessions.at(-1), { id: hash, expiresAt });
  assert.ok(!JSON.stringify(sessions).includes(token));
  (server as any).pairedTokens.set(hash, Date.now() - 1);
  await send({ authorization: `Bearer ${token}` }, "192.168.31.246");
  assert.equal(sessions.at(-1), undefined);
});
