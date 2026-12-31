import assert from "node:assert/strict";
import test from "node:test";
import { windowsDesktopEndpointIdentity } from "../src-ts/plugins/desktop-launch";

test("端口归属允许同安装位置的千问旧版进程，仍核验用户和创建时间", async () => {
  const signal = new AbortController().signal;
  let calls = 0;
  assert.equal(await windowsDesktopEndpointIdentity("/apps/QwenWorkCN/2.9.4-26122601/QwenWorkCN.exe", 9228, signal, async (file, args, options) => {
    calls++;
    assert.equal(file, "powershell.exe"); assert.equal(options?.signal, signal);
    const script = Buffer.from(args[args.length - 1], "base64").toString("utf16le");
    assert.match(script, /\$qwenRoot=if/);
    assert.ok(script.includes("$item.Name -ieq 'QwenWorkCN.exe'"));
    assert.ok(script.includes("GetDirectoryName([IO.Path]::GetDirectoryName($item.ExecutablePath)) -ieq $qwenRoot"));
    assert.ok(script.includes("GetOwnerSid")); assert.ok(script.includes("$parent.CreationDate -ge $current.CreationDate"));
    assert.ok(script.includes("LocalPort 9228"));
    return { stdout: "1540:134430000000000000\r\n" };
  }), "1540:134430000000000000");
  assert.equal(calls, 1);
  await assert.rejects(windowsDesktopEndpointIdentity("/apps/QwenWorkCN.exe", 0, signal, async () => { throw new Error("不得调用"); }), /端口无效/);
  await assert.rejects(windowsDesktopEndpointIdentity("/apps/QwenWorkCN.exe", 9228, signal, async () => ({ stdout: "无法核验" })), /进程归属无法确认/);
});
