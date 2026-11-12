import asyncio
import base64
from contextlib import suppress
from datetime import datetime, timezone
import hashlib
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
        return {"ok": True, "sessionId": snapshot.get("stored_session_id") or snapshot["session_id"]}
    if operation == "recent":
        limit = page_limit(request, 50)
        rows = (await client.rpc("session.list", scope="stored", limit=limit + 1)).get("sessions")
        if not isinstance(rows, list):
            fail("Hermes 原生任务目录格式无效")
        sessions = []
        for row in rows[:limit]:
            if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not row["id"]:
                fail("Hermes 原生任务目录缺少精确 ID")
            sessions.append({"id": row["id"], "title": str(row.get("title") or "")})
        return {"ok": True, "page": {"supported": True, "sessions": sessions, "complete": False,
                "missingReasons": ["仅当前配置的持久化目录，不含未持久化空白任务；Gateway 未返回总数或更新时间"], "readAt": read_at()}}
    session_id = str(request.get("sessionId") or "")
    if not session_id:
        fail("Hermes 会话 ID 不能为空")
    if operation == "read":
        return await read_history(client, request, session_id)
    response_id = session_id
    if operation in ("select", "completeSelected"):
        session_id, title = await select_exact(client, session_id)
        if operation == "select":
            return {"ok": True, "sessionId": response_id, "title": title}
    else:
        snapshot = await client.rpc("session.resume", session_id=session_id)
        session_id = snapshot.get("session_id") or session_id
        response_id = snapshot.get("stored_session_id") or snapshot.get("session_key") or response_id
    if operation == "resume":
        return {"ok": True}
    if operation not in ("complete", "completeSelected"):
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
            return {"ok": True, "sessionId": response_id, "text": text}
        await asyncio.sleep(0.5)
    fail("Hermes Gateway 等待超时，桌面任务可能仍在运行，请在桌面检查")


def read_at():
    return datetime.now(timezone.utc).isoformat()


def page_limit(request, maximum):
    value = request.get("limit", 20)
    if type(value) is not int or not 1 <= value <= maximum:
        fail("Hermes 任务分页参数无效")
    return value


async def live_session(client, session_id):
    rows = (await client.rpc("session.active_list")).get("sessions")
    if not isinstance(rows, list):
        fail("Hermes 已加载会话目录格式无效")
    return next((row for row in rows if isinstance(row, dict) and
                 (row.get("session_key") == session_id or row.get("id") == session_id)), None)


async def select_exact(client, session_id):
    row = await live_session(client, session_id)
    if row:
        if row.get("status") != "idle":
            fail("Hermes 目标任务正在运行或状态未知，请稍后重试")
    else:
        # shortcut: 原生目录没有按 ID 查询，超过 200 条时先在桌面加载目标后再切换。
        rows = (await client.rpc("session.list", scope="stored", limit=200)).get("sessions")
        if not isinstance(rows, list):
            fail("Hermes 原生任务目录格式无效")
        row = next((item for item in rows if isinstance(item, dict) and item.get("id") == session_id), None)
        if row is None:
            fail("Hermes 未找到精确任务 ID；目标不存在或不在可验证目录，请先在桌面加载")
    snapshot = await client.rpc("session.resume", session_id=row.get("session_key") or session_id, omit_messages=True)
    runtime_id = snapshot.get("session_id")
    actual = snapshot.get("stored_session_id") or snapshot.get("session_key")
    if not runtime_id or snapshot.get("session_id") != runtime_id or actual != (row.get("session_key") or session_id):
        fail("Hermes 精确会话身份不一致，未提交任务或保存选择")
    if snapshot.get("running") is not False:
        fail("Hermes 目标任务正在运行或状态未知，请稍后重试")
    return runtime_id, str(row.get("title") or "")


async def read_history(client, request, session_id):
    limit = page_limit(request, 100)
    row = await live_session(client, session_id)
    if row is None:
        fail("Hermes 任务未加载，无法只读正文；请先显式 switch，不会自动恢复或切换")
    history = await client.rpc("session.history", session_id=row["id"])
    current = await live_session(client, session_id)
    if current is None or current.get("id") != row["id"] or current.get("session_key") != row.get("session_key"):
        fail("Hermes 精确目标已消失或变化，请重新读取")
    messages = history.get("messages")
    if not isinstance(messages, list):
        fail("Hermes 原生任务正文格式无效")
    native_count = history.get("count")
    if type(native_count) is not int or native_count < len(messages):
        fail("Hermes 原生任务正文数量格式无效")
    turns = []
    omitted = native_count != len(messages)
    for message in messages:
        if not isinstance(message, dict):
            fail("Hermes 原生任务消息格式无效")
        text = message.get("text")
        if (message.get("role") not in ("user", "assistant") or not isinstance(text, str) or not text.strip()
                or message.get("channel") in ("analysis", "reasoning")
                or message.get("display_kind") in ("hidden", "analysis", "reasoning")):
            omitted = True
            continue
        turn = {"role": message["role"], "text": text}
        if message.get("row_id") is not None:
            turn["id"] = str(message["row_id"])
        timestamp = message.get("timestamp")
        if type(timestamp) in (int, float) and timestamp > 0:
            turn["time"] = datetime.fromtimestamp(timestamp, timezone.utc).isoformat()
        turns.append(turn)
        omitted = omitted or any(message.get(field) for field in (
            "reasoning", "thinking", "reasoning_content", "reasoning_details",
            "codex_reasoning_items", "codex_message_items", "tool_calls", "attachments"))
    snapshot = hashlib.sha256(json.dumps([session_id, turns], ensure_ascii=False, sort_keys=True).encode("utf8")).hexdigest()
    start = 0
    cursor = request.get("cursor")
    if cursor is not None:
        try:
            if not isinstance(cursor, str) or not 1 <= len(cursor) <= 4096:
                raise ValueError()
            decoded = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
            if (set(decoded) != {"sessionId", "snapshot", "offset"} or decoded["sessionId"] != session_id
                    or decoded["snapshot"] != snapshot or type(decoded["offset"]) is not int
                    or not 0 < decoded["offset"] < len(turns)):
                raise ValueError()
            start = decoded["offset"]
        except Exception:
            fail("Hermes 正文游标或快照无效，请重新读取")
    selected = turns[start:start + limit]
    if sum(len(turn["text"].encode("utf-16le")) // 2 for turn in selected) > 60000:
        fail("Hermes 任务正文超过 60,000 字符，请减小 limit；未截断")
    end = start + len(selected)
    missing = ["仅返回 Gateway 可验证的用户和助理文字；推理、工具及非文字内容不交付"] if omitted else []
    if current.get("status") != "idle":
        missing.append("任务正在运行或状态未知，正文可能尚未落入完整历史")
    if end < len(turns):
        missing.append("正文尚有后续分页")
    page = {"supported": True, "session": {"id": session_id, "title": str(row.get("title") or "")},
            "turns": selected, "complete": not missing, "missingReasons": missing, "readAt": read_at()}
    if end < len(turns):
        page["nextCursor"] = base64.urlsafe_b64encode(json.dumps({"sessionId": session_id, "snapshot": snapshot, "offset": end}).encode("utf8")).decode("ascii").rstrip("=")
    return {"ok": True, "page": page}


try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    raw = sys.stdin.read()
    request = json.loads(raw)
    print(json.dumps(asyncio.run(main(request)), ensure_ascii=False), flush=True)
except SystemExit:
    raise
except Exception as exc:
    # 只暴露异常类型和官方枚举状态，不能把含凭据的异常正文回传。
    kind = type(exc).__name__
    state = getattr(exc, "state", None)
    reason = getattr(exc, "reason_code", None)
    details = [kind]
    for value in (state, reason):
        if isinstance(value, str) and value and all(c.isascii() and (c.isalnum() or c in "_-") for c in value):
            details.append(value)
    fail("Hermes Gateway 通信失败（" + "/".join(details) + "），请在桌面检查连接与任务状态")
