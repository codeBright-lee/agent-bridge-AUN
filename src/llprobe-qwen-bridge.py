#!/usr/bin/env python3
"""
llprobe-qwen-bridge：fastaun 消息 ⇄ 千问办公（CDP 9226 tRPC）双向桥

闭环：手机 evolapp → fastaun 长连接收到消息 → 注入千问办公独立测试会话
（agent.submitMessage，协议级）→ 轮询 chats.listBySubChat 拿千问回复 →
回复文本经 fastaun 发回给发送者。

会话：固定使用千问办公独立测试会话（subChat muj55ep9426gudjw / chat muj55ep9u6wbv0eo），
同会话多轮上下文自动保持（千问 tRPC 同 subChat 连续对话）。

端口：千问办公客户端以 --remote-debugging-port=9226 运行（目标端口，不新增监听端口；
本桥使用 9226；如果同时运行豆包桥，请为其中一个客户端改用其它端口。

依赖：fastaun（aun_core）、aiohttp（Windows Store Python user site）。

用法：
    py -3.13 scripts/llprobe-qwen-bridge.py                  # 常驻（默认身份 qwenbg.agentid.cn）
    py -3.13 scripts/llprobe-qwen-bridge.py --aid <已注册AID> --slot <独立slot>
    py -3.13 scripts/llprobe-qwen-bridge.py --probe           # 自检：千问 CDP/tRPC 通道
按 Ctrl-C 退出。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import signal
import sys
import time
from datetime import datetime
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

import site

from bridge_runtime import default_qwen_workspace, python_site_candidates

for _site_dir in python_site_candidates():
    site.addsitedir(_site_dir)

import aiohttp

DEFAULT_AID = "qwenbg.agentid.cn"
DEFAULT_SLOT = "llprobe-qwen-bridge"
DEFAULT_PEER = "leiliang.agentid.cn"

QWEN_CDP = int(os.environ.get("QWEN_CDP_PORT", "9226"))
QWEN_SUBCHAT = "muj55ep9426gudjw"       # 千问独立测试会话
QWEN_CHAT = "muj55ep9u6wbv0eo"
QWEN_CWD = str(default_qwen_workspace())
QWEN_TAG = "[来自evol]"                  # 注入千问时可选前缀（--tag 开启）

AUN_HOME = str(Path(os.environ.get("AUN_HOME") or Path.home() / "agent-bridge" / "aun").resolve())
if ".evolcore" in [part.lower() for part in Path(AUN_HOME).parts]:
    raise ValueError("AUN 身份目录必须与 .evolcore 完全分开")
pending_paths, checked_paths = [Path(AUN_HOME)], set()
while pending_paths:
    current = pending_paths.pop().resolve()
    if ".evolcore" in [part.lower() for part in current.parts]:
        raise ValueError("AUN 子目录不能指向 .evolcore")
    if current in checked_paths:
        continue
    checked_paths.add(current)
    if current.is_dir():
        pending_paths.extend(entry for entry in current.iterdir() if entry.is_dir() or entry.is_symlink())
ENCRYPTION_SEED = "evol"

CONTROL_TYPES = {
    "menu.query", "menu.token.request", "menu.token.response", "menu.action",
    "control", "heartbeat", "ack", "read_receipt",
}


def ts() -> str:
    return datetime.now().strftime("%H:%M:%S")


def log(tag: str, text: str = "") -> None:
    print(f"[{ts()}] {tag} {text}".rstrip(), flush=True)


class _SdkLogFilter:
    _SDK_PREFIX = "]["

    def __init__(self, stream):
        self._stream = stream

    def write(self, s: str) -> int:
        if s and s.startswith("[") and self._SDK_PREFIX in s[:40]:
            return len(s)
        return self._stream.write(s)

    def flush(self) -> None:
        self._stream.flush()

    def __getattr__(self, name):
        return getattr(self._stream, name)


def human_text(msg: dict, show_control: bool) -> str | None:
    payload = msg.get("payload")
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except json.JSONDecodeError:
            payload = {}
    if not isinstance(payload, dict):
        payload = {}
    ptype = msg.get("payload_type") or payload.get("type") or ""
    if not show_control and ptype in CONTROL_TYPES:
        return None
    text = payload.get("text")
    if isinstance(text, str) and text.strip():
        return text.strip()
    return None


def payload_of(msg: dict) -> dict:
    p = msg.get("payload")
    if isinstance(p, dict):
        return p
    if isinstance(p, str):
        try:
            parsed = json.loads(p)
            return parsed if isinstance(parsed, dict) else {}
        except json.JSONDecodeError:
            return {}
    return {}


def is_image_payload(payload: dict) -> bool:
    return (payload.get("type") == "image"
            or str(payload.get("content_type") or "").startswith("image/")
            or bool(payload.get("attachments") or payload.get("attachment")))


# ═════════════════════ 千问办公侧：CDP 9226 + tRPC ═════════════════════

class QwenSide:
    """千问办公客户端 CDP tRPC 封装（协议级：submitMessage / listBySubChat）。"""

    def __init__(self, port: int = QWEN_CDP):
        self.port = port
        self._ws = None
        self._session = None
        self._id = 0
        self._pending = {}
        self._subchat = QWEN_SUBCHAT
        self._chat = QWEN_CHAT
        self._cwd = QWEN_CWD

    async def connect(self) -> None:
        async with aiohttp.ClientSession() as s:
            async with s.get(f"http://127.0.0.1:{self.port}/json") as r:
                targets = await r.json()
        page = next((t for t in targets if t.get("type") == "page" and "index.html" in (t.get("url") or "")), None)
        if not page:
            raise RuntimeError(f"千问主窗口 target 未找到（客户端是否以 --remote-debugging-port={self.port} 启动？）")
        self._session = aiohttp.ClientSession()
        self._ws = await self._session.ws_connect(page["webSocketDebuggerUrl"])
        self._reader = asyncio.create_task(self._read_loop())
        await self._eval("""(function(){
            if (!window.__ext_resps) {
                window.__ext_resps = [];
                window.electronTRPC.onMessage((msg) => { window.__ext_resps.push(msg); });
            }
            return 'ok';
        })()""")

    async def close(self) -> None:
        try:
            getattr(self, "_reader", None) and self._reader.cancel()
        except Exception:
            pass
        async def _close_all() -> None:
            if self._ws:
                await self._ws.close()
            if self._session:
                await self._session.close()
        try:
            await asyncio.wait_for(_close_all(), timeout=3)
        except Exception:
            pass

    async def _read_loop(self) -> None:
        try:
            while True:
                msg = await self._ws.receive(timeout=120)
                if msg.type != aiohttp.WSMsgType.TEXT:
                    continue
                d = json.loads(msg.data)
                if d.get("id") in self._pending:
                    fut = self._pending.pop(d["id"])
                    if not fut.done():
                        fut.set_result(d)
        except Exception as e:
            log("QWEN-READ", f"退出: {e}")

    async def _send_cdp(self, method: str, params: dict, timeout: float = 30) -> dict:
        self._id += 1
        msg_id = self._id
        fut = asyncio.get_event_loop().create_future()
        self._pending[msg_id] = fut
        await self._ws.send_json({"id": msg_id, "method": method, "params": params})
        return await asyncio.wait_for(fut, timeout)

    async def _eval(self, expr: str, timeout: float = 30):
        r = await self._send_cdp("Runtime.evaluate",
                                 {"expression": expr, "returnByValue": True, "awaitPromise": True}, timeout)
        if "exceptionDetails" in r.get("result", {}):
            raise RuntimeError("页面 JS 异常: " + json.dumps(r["result"]["exceptionDetails"], ensure_ascii=False)[:200])
        return (r.get("result", {}).get("result", {}) or {}).get("value")

    async def _trpc(self, path: str, typ: str, input_obj: dict, wait_ms: int = 20000) -> dict:
        op_id = "ext-" + str(time.time_ns())[-10:]
        op = {"id": op_id, "type": typ, "path": path, "input": {"json": input_obj, "meta": {}}}
        await self._eval(f"""(() => {{
            window.electronTRPC.sendMessage({{ method: 'request', operation: {json.dumps(op, ensure_ascii=False)} }});
            return 'sent';
        }})()""")
        deadline = time.time() + wait_ms / 1000
        while time.time() < deadline:
            await asyncio.sleep(0.4)
            res = await self._eval(f"""(() => {{
                const arr = window.__ext_resps;
                const hit = arr.findIndex(m => m && m.id === {json.dumps(op_id)});
                if (hit >= 0) {{ const m = arr[hit]; arr.splice(hit, 1); return JSON.stringify(m); }}
                return null;
            }})()""")
            if res and res != "null":
                return json.loads(res)
        return {"timeout": True}

    async def submit(self, text: str) -> dict:
        return await self._trpc("agent.submitMessage", "mutation",
                                {"subChatId": self._subchat, "chatId": self._chat, "prompt": text, "cwd": self._cwd})

    async def submit_ui(self, text: str) -> None:
        """通过千问主窗口真实输入框提交，不依赖 AID 或固定 subChat。"""
        focused = await self._eval("""(() => {
            const el = document.querySelector('.chat-input-editor-text');
            if (!el) return false;
            el.focus();
            return true;
        })()""")
        if not focused:
            raise RuntimeError("千问输入框未找到")
        await self._send_cdp("Input.insertText", {"text": text})
        for typ in ("keyDown", "keyUp"):
            await self._send_cdp("Input.dispatchKeyEvent", {
                "type": typ, "key": "Enter", "code": "Enter",
                "windowsVirtualKeyCode": 13, "nativeVirtualKeyCode": 13,
            })

    async def wait_ui_reply(self, before_count: int, timeout_s: float = 240.0) -> str:
        """等待 UI 中新的已完成 assistant 文本。"""
        deadline = time.time() + timeout_s
        while time.time() < deadline:
            await asyncio.sleep(2)
            raw = await self._eval("""JSON.stringify([...document.querySelectorAll(
                '[data-assistant-message-id] [data-message-id][data-part-type="text"]'
            )].map(el => ({
                id: el.getAttribute('data-message-id'),
                text: el.innerText
            })))""")
            try:
                messages = json.loads(raw or "[]")
            except json.JSONDecodeError:
                messages = []
            if len(messages) > before_count:
                for message in reversed(messages):
                    if message.get("text", "").strip():
                        return message["text"].strip()
        return ""

    async def list_messages(self, limit: int = 50) -> list:
        r = await self._trpc("chats.listBySubChat", "query", {"subChatId": self._subchat, "limit": limit})
        try:
            return r["result"]["data"]["json"]["messages"]
        except Exception:
            return []

    @staticmethod
    def text_of(m: dict) -> str:
        return " ".join(p.get("text", "") for p in m.get("parts", []) if p.get("type") == "text").strip()

    async def wait_reply_after(self, base_seq: int, timeout_s: float = 240.0,
                               stable_rounds: int = 3) -> str:
        """等待 seq>base_seq 的千问回复，文本连续 stable_rounds 轮不变才返回（防流式中途截断）。"""
        deadline = time.time() + timeout_s
        last = ""
        stable = 0
        while time.time() < deadline:
            await asyncio.sleep(2)
            try:
                msgs = await self.list_messages(50)
            except Exception as e:
                log("…", f"list 异常: {e}")
                continue
            cur = ""
            for m in msgs:
                if m.get("role") == "assistant" and m.get("sequence", -1) > base_seq:
                    t = self.text_of(m)
                    if t:
                        cur = t
            if cur and cur == last:
                stable += 1
                if stable >= stable_rounds:
                    return cur
            elif cur:
                last = cur
                stable = 0
        return last


# ═════════════════════ 主流程：fastaun 收信 → 千问办公处理 → 回发 ═════════════════════

async def run(args: argparse.Namespace) -> int:
    from aun_core import AIDStore, AUNClient
    from aun_core.logger import NullLogger

    log("▶", "llprobe2 ⇄ 千问办公 双向桥")
    log("▶", f"AID={args.aid}  slot={args.slot}  千问CDP端口={QWEN_CDP}  subChat={QWEN_SUBCHAT}")

    sys.stderr = _SdkLogFilter(sys.stderr)
    sys.stdout = _SdkLogFilter(sys.stdout)

    # 千问侧连接（先连，失败即报错退出）
    qwen = QwenSide(QWEN_CDP)
    try:
        await qwen.connect()
        log("✓", f"千问办公 CDP 已连接（{QWEN_CDP}）")
    except Exception as exc:
        log("✗", f"千问办公连接失败: {type(exc).__name__}: {exc}")
        log("✗", f"请确认千问办公客户端以 --remote-debugging-port={QWEN_CDP} 启动")
        return 1

    store = AIDStore(AUN_HOME, ENCRYPTION_SEED, slot_id=args.slot, logger=NullLogger())
    res = store.load(args.aid)
    if not res.ok:
        log("✗", f"身份加载失败 [{res.error.code}]: {res.error.message}")
        log("✗", f"AID {args.aid} 未注册或 slot 不可用；可用已注册 AID 的 --aid 指定，或先注册")
        await qwen.close()
        store.close()
        return 1
    aid_obj = res.data["aid"]
    log("✓", f"身份加载成功: {aid_obj.aid}")

    stop = asyncio.Event()
    try:
        object.__setattr__(aid_obj, "debug", False)
    except Exception:
        pass
    client = AUNClient(aid_obj)
    client._log = NullLogger()

    def silence(obj, depth=0, seen=None):
        if depth > 3 or obj is None:
            return
        if seen is None:
            seen = set()
        if id(obj) in seen:
            return
        seen.add(id(obj))
        if hasattr(obj, "_log"):
            try:
                obj._log = NullLogger()
            except Exception:
                pass
        for attr in ("_keystore", "_tokenStore", "_token_store", "_transport",
                     "_discovery", "_e2ee", "_auth", "_dispatcher", "_registerFlow"):
            silence(getattr(obj, attr, None), depth + 1, seen)

    silence(client)
    stats = {"received": 0, "forwarded": 0, "failed": 0}

    async def send_text(sender: str, text: str) -> None:
        try:
            res = await client.call("message.send", {
                "to": sender, "payload": {"type": "text", "text": text},
            })
            ok = isinstance(res, dict) and res.get("status") in ("delivered", "sent", "ok")
            if ok:
                stats["forwarded"] += 1
                log("📤", f"已回复 → {sender}  (status={res.get('status')})")
            else:
                log("✗", f"回发异常: {json.dumps(res, ensure_ascii=False)[:200]}")
        except Exception as exc:
            log("✗", f"回发失败: {type(exc).__name__}: {exc}")

    async def handle(msg: dict) -> None:
        sender = msg.get("from") or "?"
        payload = payload_of(msg)
        ptype = msg.get("payload_type") or payload.get("type") or ""
        if ptype in CONTROL_TYPES and not args.show_control:
            return
        stats["received"] += 1

        # ── 图片消息：千问 tRPC 图片注入未验证，第一版回执说明 ──
        if is_image_payload(payload) or ptype == "image":
            log("🖼", f"收到图片消息 from={sender}（千问桥暂未接通图片注入）")
            await send_text(sender, "收到图片 📷（本千问桥暂只支持文字，请发文字消息）")
            return

        text = human_text(msg, args.show_control)
        if text is None:
            return
        log("📩", f"收到消息 from={sender}: {text[:80]}")

        prompt = f"{QWEN_TAG} {text}" if args.tag else text
        try:
            # ① 记录当前千问侧最新 user seq 基线
            msgs = await qwen.list_messages(50)
            base_seq = max((m.get("sequence", -1) for m in msgs), default=-1)
            # ② 注入千问测试会话
            resp = await qwen.submit(prompt)
            queued = (resp.get("result", {}).get("data", {}).get("json", {}) or {}).get("queued")
            log("…", f"→ 千问已接收 (queued={queued})，等待回复...")
            # ③ 等千问回复
            reply = await qwen.wait_reply_after(base_seq, timeout_s=args.timeout)
            if not reply:
                raise RuntimeError("千问超时未回复")
            log("✓", f"千问回复: {reply[:120]}")
        except Exception as exc:
            log("✗", f"千问处理失败: {type(exc).__name__}: {exc}")
            reply = f"[千问桥接失败] {type(exc).__name__}: {exc}"
            stats["failed"] += 1

        await send_text(sender, reply)

    # 消息串行队列：单 worker 依次消费，保证同会话顺序
    msg_queue: asyncio.Queue[dict] = asyncio.Queue()

    def on_message(msg) -> None:
        if not isinstance(msg, dict):
            return
        msg_queue.put_nowait(msg)

    async def queue_worker() -> None:
        while True:
            msg = await msg_queue.get()
            try:
                await handle(msg)
            except Exception as exc:
                log("✗", f"处理异常: {type(exc).__name__}: {exc}")
            finally:
                msg_queue.task_done()

    def on_disconnect(data) -> None:
        log("⚡", "网关断开，SDK 将自动重连...")

    def on_connected(data) -> None:
        log("✓", "网关已连接")

    client.on("message.received", on_message)
    client.on("gateway.disconnected", on_disconnect)
    client.on("connection.state", on_connected)

    log("…", "正在连接网关（自动发现）...")
    try:
        await client.connect({
            "auto_reconnect": True,
            "retry_max_attempts": 0,
            "retry_initial_delay": 1.0,
            "retry_max_delay": 300.0,
        })
    except Exception as exc:
        log("✗", f"连接失败: {type(exc).__name__}: {exc}")
        await qwen.close()
        store.close()
        return 1
    log("✓", f"已连接！aid={client.aid}  state={client.state}")

    worker_task = asyncio.create_task(queue_worker())
    log("▶", "桥接常驻中：手机 evolapp 发消息 → 千问办公测试会话处理 → 回复原路返回。Ctrl-C 退出。")

    def _shutdown(*_):
        stop.set()

    try:
        loop_ = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop_.add_signal_handler(sig, _shutdown)
            except (NotImplementedError, ValueError):
                pass
        await stop.wait()
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass

    worker_task.cancel()
    try:
        await worker_task
    except (asyncio.CancelledError, Exception):
        pass

    print()
    log("■", f"正在断开...（收到 {stats['received']} 条，转发 {stats['forwarded']} 条，失败 {stats['failed']} 条）")
    try:
        await client.close()
    except Exception:
        pass
    await qwen.close()
    store.close()
    log("■", "已退出")
    return 0


async def probe() -> int:
    """自检：千问 CDP + tRPC 通道。"""
    log("▶", "千问桥自检")
    qwen = QwenSide(QWEN_CDP)
    try:
        await qwen.connect()
        log("✓", "CDP 连接 OK")
        msgs = await qwen.list_messages(10)
        log("✓", f"listBySubChat OK（{len(msgs)} 条消息）")
        # 发一条自检消息验证闭环
        msgs = await qwen.list_messages(50)
        base = max((m.get("sequence", -1) for m in msgs), default=-1)
        resp = await qwen.submit("自检：请回复'千问桥通道正常'。")
        log("✓", f"submitMessage OK（queued={resp.get('result', {}).get('data', {}).get('json', {}).get('queued')}）")
        reply = await qwen.wait_reply_after(base, timeout_s=180)
        log("✓", f"千问回复: {reply[:120]}")
        await qwen.close()
        return 0
    except Exception as exc:
        log("✗", f"自检失败: {type(exc).__name__}: {exc}")
        try:
            await qwen.close()
        except Exception:
            pass
        return 1


async def direct(text: str, timeout_s: float) -> int:
    """不接入 AUN，直接通过千问办公 UI 验证一条消息闭环。"""
    qwen = QwenSide(QWEN_CDP)
    try:
        await qwen.connect()
        raw = await qwen._eval("""JSON.stringify([...document.querySelectorAll(
            '[data-assistant-message-id] [data-message-id][data-part-type="text"]'
        )].length)""")
        before_count = int(raw or "0")
        await qwen.submit_ui(text)
        reply = await qwen.wait_ui_reply(before_count, timeout_s)
        if not reply:
            raise RuntimeError("千问办公 UI 超时未返回回复")
        log("✓", f"千问回复: {reply}")
        return 0
    except Exception as exc:
        log("✗", f"直连自检失败: {type(exc).__name__}: {exc}")
        return 1
    finally:
        await qwen.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="llprobe2 ⇄ 千问办公 双向桥")
    parser.add_argument("--aid", default=DEFAULT_AID, help=f"AUN 身份（默认 {DEFAULT_AID}，需已注册）")
    parser.add_argument("--slot", default=DEFAULT_SLOT, help=f"消费 slot（默认 {DEFAULT_SLOT}）")
    parser.add_argument("--peer", default=DEFAULT_PEER)
    parser.add_argument("--tag", action="store_true", help="注入千问时加 [来自evol] 前缀")
    parser.add_argument("--timeout", type=float, default=240.0, help="等待千问回复超时秒数")
    parser.add_argument("--show-control", action="store_true", help="控制类消息也交给千问处理")
    parser.add_argument("--probe", action="store_true", help="自检千问通道后退出")
    parser.add_argument("--direct", metavar="TEXT", help="不接入 AID，直接通过千问办公 UI 发送文本")
    args = parser.parse_args()

    try:
        if args.probe:
            return asyncio.run(probe())
        if args.direct is not None:
            return asyncio.run(direct(args.direct, args.timeout))
        return asyncio.run(run(args))
    except KeyboardInterrupt:
        print()
        log("■", "已中断")
        return 0


if __name__ == "__main__":
    sys.exit(main())

