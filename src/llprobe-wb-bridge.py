#!/usr/bin/env python3
"""
llprobe-wb-bridge：fastaun 消息 ⇄ 本地 WorkBuddy（codebuddy CLI）双向桥

闭环：手机 evolapp → fastaun 长连接收到消息 → 调 codebuddy CLI（WorkBuddy 自带 agent）
拿到回复 → 回复文本经 fastaun 发回给发送者。

会话管理：每个对端 AID 固定一个 codebuddy --session-id（sanitize 后），多轮上下文自动保持。

依赖：fastaun（aun_core）、aiohttp（Windows Store Python user site）。
      codebuddy CLI 来自 WorkBuddy 安装目录（node 运行）。

用法：
    py -3.13 scripts/llprobe-wb-bridge.py                 # 常驻
    py -3.13 scripts/llprobe-wb-bridge.py --aid llprobe-wb.agentid.cn
    py -3.13 scripts/llprobe-wb-bridge.py --test "一句话"  # 自检：CLI 可用 + 发一条消息
按 Ctrl-C 退出。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import shutil
import signal
import sys
from datetime import datetime
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

# ── 平台细节：本机 Windows Store Python user site（当前会话环境不会自动加载） ──
import site

from bridge_runtime import find_codebuddy, python_site_candidates

for _site_dir in python_site_candidates():
    site.addsitedir(_site_dir)

import aiohttp

SCRIPT_DIR = Path(__file__).resolve().parent

DEFAULT_AID = "llprobe-wb.agentid.cn"
DEFAULT_SLOT = "llprobe-wb-bridge"
DEFAULT_PEER = "leiliang.agentid.cn"

# ── CodeBuddy CLI：官方独立版 @tencent-ai/codebuddy-code（2.159.0，已 /login 登录） ──
# 2026-09-29 变更：WorkBuddy 内置 CLI 升至 2.147.0 后失去 TUI 且登录态不共享（仍报 Authentication required），
# 故改用官方独立版。登录态在 ~/.codebuddy，实测 `codebuddy -p "..."` 可对话、--session-id 保持多轮。
_CODEBUDDY = find_codebuddy()
_DEFAULT_CODEBUDDY_DIR = (
    Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    / "npm" / "node_modules" / "@tencent-ai" / "codebuddy-code"
)
CB_NPM_DIR = _CODEBUDDY[0] if _CODEBUDDY else Path(
    os.environ.get("CODEBUDDY_NPM_DIR", str(_DEFAULT_CODEBUDDY_DIR))
).expanduser()
CB_CODEBUDDY = _CODEBUDDY[1] if _CODEBUDDY else CB_NPM_DIR / "bin" / "codebuddy"
MODEL = ""  # 留空用默认（快速 GLM）；可指定 --model glm-5.1 等

# EvolCore AUN 数据根（与 llprobe-watch.py 一致）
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
    """吞掉 SDK 自身打到 stdout/stderr 的 [LEVEL][module] 日志行（同 llprobe-watch）。"""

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


# ═══════════════════════════════════════════════════════════════
# WorkBuddy 侧：codebuddy CLI 调用（协议级，非 CDP 注入）
# ═══════════════════════════════════════════════════════════════

def sanitize_session_id(aid: str) -> str:
    """AID → 合法 codebuddy session-id（字母数字开头，仅字母/数字/连字符/下划线）。"""
    s = re.sub(r"[^A-Za-z0-9_-]", "-", aid).strip("-")
    if not s:
        s = "wb"
    if not (s[0].isalnum()):
        s = "wb-" + s
    return s[:80]


async def workbuddy_send(text: str, session_id: str, timeout: float = 240.0) -> str:
    """调 codebuddy CLI 非交互问答，返回回复文本。

    实测：node bin/codebuddy -p "<text>" --session-id <sid> --output-format text
    输出即回复正文。同一 session-id 自动保持多轮上下文。
    """
    node = shutil.which("node")
    if not node:
        raise RuntimeError("未找到 node（codebuddy CLI 依赖 node 运行）")
    if not CB_CODEBUDDY.is_file():
        raise RuntimeError(
            f"未找到 codebuddy CLI: {CB_CODEBUDDY}；请安装 @tencent-ai/codebuddy-code，或设置 CODEBUDDY_NPM_DIR"
        )

    cmd = [node, str(CB_CODEBUDDY), "-p", text, "--session-id", session_id,
           "--output-format", "text"]
    if MODEL:
        cmd += ["--model", MODEL]

    log("…", f"→ codebuddy CLI (session={session_id}) ...")
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        cwd=str(CB_NPM_DIR),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except Exception:
            pass
        raise TimeoutError(f"codebuddy 回复超时（>{timeout:.0f}s）")

    reply = out.decode("utf-8", "ignore").strip()
    if not reply:
        err_text = err.decode("utf-8", "ignore").strip()[-300:]
        raise RuntimeError(f"codebuddy 无输出: {err_text}")

    # 过滤可能的 CLI 自身日志前缀（若未来版本输出混入日志，这里兜底）
    lines = [ln for ln in reply.splitlines()
             if not (ln.startswith("[") and "][" in ln[:40])]
    return "\n".join(lines).strip() or reply


# ═══════════════════════════════════════════════════════════════
# 主流程：fastaun 收信 → WorkBuddy 处理 → 回发
# ═══════════════════════════════════════════════════════════════

async def run(args: argparse.Namespace) -> int:
    from aun_core import AIDStore, AUNClient
    from aun_core.logger import NullLogger

    log("▶", "llprobe-wb ⇄ WorkBuddy(codebuddy CLI) 双向桥")
    log("▶", f"AID={args.aid}  slot={args.slot}  codebuddy={CB_CODEBUDDY}")
    log("▶", f"codebuddy 存在: {CB_CODEBUDDY.exists()}  node: {shutil.which('node') or '未找到'}")

    sys.stderr = _SdkLogFilter(sys.stderr)
    sys.stdout = _SdkLogFilter(sys.stdout)

    store = AIDStore(AUN_HOME, ENCRYPTION_SEED, slot_id=args.slot, logger=NullLogger())
    res = store.load(args.aid)
    if not res.ok:
        log("✗", f"身份加载失败 [{res.error.code}]: {res.error.message}")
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

    async def handle(msg: dict) -> None:
        sender = msg.get("from") or "?"
        payload = payload_of(msg)
        ptype = msg.get("payload_type") or payload.get("type") or ""
        if ptype in CONTROL_TYPES and not args.show_control:
            return
        stats["received"] += 1

        # ── 图片消息：暂不支持注入 WorkBuddy，回复元数据说明 ──
        if ptype == "image" or str(payload.get("content_type") or "").startswith("image/"):
            print()
            log("🖼", f"收到图片消息 from={sender}（当前 WorkBuddy bridge 暂未接通图片注入）")
            try:
                await client.call("message.send", {
                    "to": sender,
                    "payload": {"type": "text",
                                "text": "收到图片 📷（本 bridge 暂不支持图片处理，请发文字）"},
                })
            except Exception as exc:
                log("✗", f"图片回执发送失败: {type(exc).__name__}: {exc}")
            return

        text = human_text(msg, args.show_control)
        if text is None:
            return
        log("📩", f"收到消息 from={sender}: {text[:80]}")

        session_id = sanitize_session_id(sender)
        try:
            reply = await workbuddy_send(text, session_id)
            log("✓", f"WorkBuddy 回复: {reply[:120]}")
        except Exception as exc:
            log("✗", f"WorkBuddy 处理失败: {type(exc).__name__}: {exc}")
            reply = f"[WorkBuddy 桥接失败] {type(exc).__name__}: {exc}"
            stats["failed"] += 1

        try:
            res_send = await client.call("message.send", {
                "to": sender,
                "payload": {"type": "text", "text": reply},
            })
            ok = isinstance(res_send, dict) and res_send.get("status") in ("delivered", "sent", "ok")
            if ok:
                stats["forwarded"] += 1
                log("📤", f"已回复 → {sender}  (status={res_send.get('status')})")
            else:
                log("✗", f"回发异常: {json.dumps(res_send, ensure_ascii=False)[:200]}")
        except Exception as exc:
            log("✗", f"回发失败: {type(exc).__name__}: {exc}")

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
        store.close()
        return 1
    log("✓", f"已连接！aid={client.aid}  state={client.state}")

    # 启动自检：codebuddy CLI 可用性
    try:
        node = shutil.which("node")
        if not node:
            log("⚠", "未找到 node，codebuddy CLI 不可用（消息仍会接收，处理会失败）")
        else:
            log("✓", f"node 就绪: {node}")
    except Exception as exc:
        log("⚠", f"自检异常: {exc}")

    worker_task = asyncio.create_task(queue_worker())
    log("▶", "桥接常驻中：手机 evolapp 发消息 → WorkBuddy(codebuddy) 处理 → 回复原路返回。Ctrl-C 退出。")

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
    store.close()
    log("■", "已退出")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="llprobe-wb ⇄ WorkBuddy 双向桥")
    parser.add_argument("--aid", default=DEFAULT_AID)
    parser.add_argument("--slot", default=DEFAULT_SLOT, help=f"消费 slot（默认 {DEFAULT_SLOT}）")
    parser.add_argument("--peer", default=DEFAULT_PEER)
    parser.add_argument("--model", default="", help="codebuddy 模型 ID（默认留空=WorkBuddy 默认模型）")
    parser.add_argument("--show-control", action="store_true", help="控制类消息也交给 WorkBuddy 处理")

    parser.add_argument("--test", metavar="TEXT", help="只测试 CodeBuddy CLI，不连接 AUN 网关")
    args = parser.parse_args()

    if args.model:
        globals()["MODEL"] = args.model

    try:
        if args.test is not None:
            return asyncio.run(_test_cli(args.test))
        return asyncio.run(run(args))
    except KeyboardInterrupt:
        print()
        log("■", "已中断")
        return 0


async def _test_cli(text: str) -> int:
    log("▶", f"CodeBuddy CLI 自检: {CB_CODEBUDDY}")
    try:
        reply = await workbuddy_send(text, sanitize_session_id("local-test"))
    except Exception as exc:
        log("✗", f"自检失败: {type(exc).__name__}: {exc}")
        return 1
    log("✓", f"CodeBuddy 回复: {reply[:500]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
