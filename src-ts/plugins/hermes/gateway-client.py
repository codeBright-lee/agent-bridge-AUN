import asyncio
from contextlib import suppress
import json
import os
import sys
import uuid


def fail(message):
    print(json.dumps({"ok": False, "error": str(message)[:500]}, ensure_ascii=False), flush=True)
    raise SystemExit(1)


async def main(request):
    source = os.environ.get("HERMES_AGENT_SOURCE")
    if not source:
        fail("未找到 Hermes 源码目录")
    sys.path.insert(0, source)
    try:
        from pathlib import Path
        from pm.environments import activate_dependencies
        activate_dependencies(Path(source))
        from hermes_cli.gateway_client import connect_gateway
    except Exception as exc:
        fail("Hermes Gateway 客户端不可用，请检查官方安装及依赖")
    os.environ.pop("HERMES_TUI_GATEWAY_URL", None)
    os.environ.pop("HERMES_TUI_GATEWAY_TOKEN", None)
    async with connect_gateway() as client:
        async def drain_events():
            while True:
                await client.events.get()
        # 事件队列必须持续消费，避免长回复阻塞官方客户端的 RPC 读取。
        drain = asyncio.create_task(drain_events())
        try:
            return await operate(client, request)
        finally:
            drain.cancel()
            with suppress(asyncio.CancelledError):
                await drain


async def operate(client, request):
    operation = request.get("op")
    if operation == "health":
        await client.rpc("session.list", scope="live", limit=1)
        return {"ok": True}
    if operation == "create":
        snapshot = await client.rpc("session.create", source="gui", request_id=str(uuid.uuid4()), title=str(request.get("title") or "Agent Bridge"))
        return {"ok": True, "sessionId": snapshot["session_id"]}
    session_id = str(request.get("sessionId") or "")
    if not session_id:
        fail("Hermes 会话 ID 不能为空")
    await client.rpc("session.resume", session_id=session_id)
    if operation == "resume":
        return {"ok": True}
    if operation != "complete":
        fail("不支持的 Hermes 操作")
    text = str(request.get("task") or "")
    images = []
    try:
        for item in request.get("attachments") or []:
            if item["kind"] == "image":
                staged = await client.rpc("image.attach_bytes", session_id=session_id,
                                          content_base64=item["data"], filename=item["filename"])
                if staged.get("attached") is not True:
                    raise ValueError("图片暂存未完成")
                images.append({"path": staged["path"], "mime": staged["mime"]})
            elif item["kind"] == "file":
                staged = await client.rpc("file.attach", session_id=session_id,
                                          data_url="data:" + item["contentType"] + ";base64," + item["data"],
                                          name=item["filename"])
                if staged.get("attached") is not True or not staged.get("ref_text"):
                    raise ValueError("文件暂存未完成")
                text += "\n" + staged["ref_text"]
            else:
                raise ValueError("附件类型无效")
    except Exception:
        fail("Hermes 附件暂存失败，未提交任务，请检查桌面附件限制")
    params = {"session_id": session_id, "text": text, "submission_id": str(uuid.uuid4())}
    if images:
        params["attachments"] = images
    admission = await client.rpc("prompt.submit", **params)
    admission_id = admission.get("admission_id")
    if not admission_id:
        fail("Hermes Gateway 未返回 admission_id")
    deadline = asyncio.get_running_loop().time() + max(1, int(request.get("timeoutMs") or 1200000)) / 1000
    while asyncio.get_running_loop().time() < deadline:
        receipt = await client.rpc("prompt.receipt", session_id=session_id, admission_id=admission_id, include_result=True)
        if receipt.get("status") == "terminal":
            result = receipt.get("result") or {}
            if receipt.get("outcome") != "completed":
                fail("Hermes Gateway 任务未完成，请在桌面检查")
            text = result.get("final_response")
            if not isinstance(text, str) or not text.strip():
                fail("Hermes Gateway 未返回文字")
            return {"ok": True, "sessionId": session_id, "text": text}
        await asyncio.sleep(0.5)
    fail("Hermes Gateway 等待超时，桌面任务可能仍在运行，请在桌面检查")


try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    raw = sys.stdin.read()
    request = json.loads(raw)
    print(json.dumps(asyncio.run(main(request)), ensure_ascii=False), flush=True)
except SystemExit:
    raise
except Exception as exc:
    fail("Hermes Gateway 通信失败，请在桌面检查连接与任务状态")
