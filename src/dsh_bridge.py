#!/usr/bin/env python3
"""
dsh_bridge：fastaun 消息 ⇄ 本地 DSH（DeepSeek Harness headless）双向桥

闭环：手机 evolapp → fastaun 长连接收到消息 → spawn DSH headless CLI
（--profile headless --json，任务经 stdin 传入）→ 解析 NDJSON 取回复
→ 回复文本经 fastaun 发回给发送者。

多轮：每个发送者（sender AID）维护一个 DSH Session（headless 创建后持久化在
~/.dsh/sessions/），映射存于本脚本同目录 dsh-sessions.json。首次收到某 sender
消息 → 不带 --session-id 跑一次 → 从 NDJSON 的 session 事件拿到 sessionId 保存；
后续该 sender 的消息带 --session-id 续聊，上下文保持（已验证 turn 2 缓存命中）。

模型凭证：headless profile 默认要求 DEEPSEEK_API_KEY（provider deepseek-official）；
本桥默认用 --patch 把 provider 切到 deepseek-account（平台账号，凭证在
~/.dsh/.credentials.yaml，与桌面版一致），无需 API key。

图片：当前版本收到 image 消息 → 下载落盘 → 回发确认文本 + 图片元数据文本
（DSH 侧图片注入待验证，留 TODO）。

依赖：fastaun（aun_core）、aiohttp（均装在 Windows Store Python 的 user site）。
DSH：D:\\DSH\\DeepSeek Harness.exe（以 ELECTRON_RUN_AS_NODE=1 运行 cli.js，同 dsh.cmd）。

用法：
    py -3.13 dsh_bridge.py --self-test "你好"      # 只验证 DSH 后端（不连 fastaun）
    py -3.13 dsh_bridge.py                          # 常驻：evolapp → DSH → 回复
    py -3.13 dsh_bridge.py --cwd D:\\work           # 指定 DSH 工作目录（session cwd）
按 Ctrl-C 退出。
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import mimetypes
import os
import signal
import sys
from datetime import datetime
from pathlib import Path

# ── 平台细节：本机 Windows Store Python user site（当前会话环境不会自动加载） ──
import site

_USER_SITE = (
    r"C:\Users\agentcp\AppData\Local\Packages\PythonSoftwareFoundation.Python.3.13_qbz5n2kfra8p0"
    r"\LocalCache\local-packages\Python313\site-packages"
)
site.addsitedir(_USER_SITE)

import aiohttp

SCRIPT_DIR = Path(__file__).resolve().parent
DOWNLOAD_DIR = SCRIPT_DIR / "dsh-downloads"

DEFAULT_AID = "dsh-probe.agentid.cn"
DEFAULT_SLOT = "dsh-bridge"            # DSH 桥专用身份/slot（与豆包 llprobe 完全分离）
DEFAULT_PEER = "leiliang.agentid.cn"
GREET_AID = "leiliang.agentid.cn"     # 启动后可达性问候目标（用户手机身份）

# ── DSH headless 通道（本机实测参数） ──
DSH_EXE = r"D:\Programs\DeepSeek Harness\DeepSeek Harness.exe"
DSH_CLI_JS = (
    r"D:\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js"
)
DSH_PATCH = SCRIPT_DIR / "headless-account.patch.yml"   # provider=deepseek-account
DSH_TIMEOUT = 300                                       # 单次任务最长等待（s）

SESSION_MAP_FILE = SCRIPT_DIR / "dsh-sessions.json"    # sender AID → {session_id, cwd}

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


# ── fastaun 图片消息（payload 只带元数据，图片本体走 storage） ──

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
    ptype = payload.get("type") or payload.get("payload_type") or ""
    ct = str(payload.get("content_type") or "")
    return ptype == "image" or ct.startswith("image/")


def first_attachment(payload: dict) -> dict:
    """提取 payload 里的第一个附件（兼容 attachments 列表 / attachment 字典 / 顶层字段）。"""
    atts = payload.get("attachments") or payload.get("attachment")
    if isinstance(atts, dict):
        return atts
    if isinstance(atts, list) and atts:
        return atts[0]
    return {}


def image_meta(payload: dict) -> dict:
    """归一化图片消息的元数据：att 字段优先，回退顶层 payload 字段。"""
    att = first_attachment(payload)
    meta = {
        "object_key": att.get("object_key") or payload.get("object_key") or "",
        "content_type": att.get("content_type") or payload.get("content_type") or "image/jpeg",
        "filename": att.get("filename") or payload.get("filename") or "",
        "sha256": att.get("sha256") or payload.get("sha256") or "",
        "size_bytes": att.get("size_bytes") or payload.get("size_bytes") or 0,
        "owner_aid": att.get("owner_aid") or payload.get("owner_aid") or "",
        "bucket": att.get("bucket") or payload.get("bucket") or "",
    }
    if not meta["filename"] and meta["object_key"]:
        meta["filename"] = meta["object_key"].split("/")[-1]
    return meta


def infer_owner(object_key: str) -> str:
    """从 object_key 推断 owner_aid（下载别人的 object 必须带 owner_aid）。"""
    parts = object_key.split("/")
    if parts and parts[0] == "chat" and len(parts) > 1:
        return parts[1]
    if parts and "." in parts[0]:
        return parts[0]
    return ""


def describe_image_payload(payload: dict) -> str:
    lines = []
    for k in ("type", "content_type", "filename", "sha256", "object_key",
              "size_bytes", "alt", "width", "height"):
        v = payload.get(k)
        if v is not None:
            lines.append(f"  {k}: {v}")
    atts = payload.get("attachments") or payload.get("attachment")
    if atts:
        if isinstance(atts, dict):
            atts = [atts]
        for i, a in enumerate(atts):
            lines.append(f"  attachment[{i}]:")
            for k in ("object_key", "content_type", "filename",
                      "sha256", "size_bytes", "owner_aid", "bucket"):
                v = a.get(k)
                if v is not None:
                    lines.append(f"    {k}: {v}")
    return "\n".join(lines) if lines else "  (无结构化字段)"


async def download_image(client, payload: dict, download_dir: Path) -> str | None:
    """从 storage 下载图片，返回本地保存路径。"""
    meta = image_meta(payload)
    object_key = meta["object_key"]
    if not object_key:
        log("⚠", "没有 object_key，无法下载")
        return None

    filename = meta["filename"] or "image.bin"
    save_path = download_dir / filename
    download_dir.mkdir(parents=True, exist_ok=True)

    log("…", f"获取下载 URL: {object_key}")
    try:
        ticket_params = {"object_key": object_key}
        owner = meta.get("owner_aid") or infer_owner(object_key)
        if owner:
            ticket_params["owner_aid"] = owner
        if meta.get("bucket"):
            ticket_params["bucket"] = meta["bucket"]
        ticket = await client.call("storage.create_download_ticket", ticket_params)
        dl_url = ticket.get("download_url") or ticket.get("url")
        if not dl_url:
            log("✗", f"没有 download_url: {ticket}")
            return None

        async with aiohttp.ClientSession() as http:
            async with http.get(dl_url) as resp:
                if resp.status != 200:
                    log("✗", f"下载 HTTP {resp.status}")
                    return None
                img_data = await resp.read()

        save_path.write_bytes(img_data)
        log("✓", f"图片已保存: {save_path} ({len(img_data)} bytes)")
        return str(save_path)

    except Exception as exc:
        log("✗", f"下载失败: {type(exc).__name__}: {exc}")
        return None


# ═══════════════════════════════════════════════════════════════
# DSH 侧：spawn headless CLI，任务经 stdin，解析 NDJSON 取回复
# ═══════════════════════════════════════════════════════════════

def _dsh_env() -> dict:
    env = os.environ.copy()
    env["ELECTRON_RUN_AS_NODE"] = "1"
    return env


def _is_noise(line: str) -> bool:
    """过滤 DSH/Electron 启动噪音（crashpad 注册失败等），不影响 NDJSON 解析。"""
    return (
        "ERROR:third_party" in line
        or "crashpad" in line
        or line.startswith("Usage:")
        or line.startswith("Options:")
        or line.startswith("Arguments:")
        or "Please report bugs" in line
    )


async def dsh_send(task_text: str, session_id: str | None = None,
                   cwd: str | None = None, timeout: float = DSH_TIMEOUT,
                   extra_flags: list[str] | None = None) -> tuple[str, str | None]:
    """向 DSH headless 提交一次任务，返回 (回复文本, session_id)。

    - task_text 经 stdin 传入（headless 支持 task 参数 `-` 读 stdin），
      避免命令行转义问题。
    - session_id 为空 → 新建会话；非空 → 以 --session-id 续聊。
    - 返回的 session_id：新建时来自 NDJSON 的 session 事件，续聊时为原值。
    - 异常（超时/DSH 报错）抛出 RuntimeError，消息给到桥上层回发。
    """
    cmd = [
        DSH_EXE, "--expose-internals", DSH_CLI_JS,
        "--profile", "headless",
        "--patch", str(DSH_PATCH),
        "--json",
    ]
    if extra_flags:
        cmd.extend(extra_flags)
    if session_id:
        cmd.extend(["--session-id", session_id])
    cmd.append("-")  # 任务从 stdin 读取

    if not DSH_PATCH.exists():
        raise RuntimeError(f"patch 文件不存在: {DSH_PATCH}")

    log("…", f"dsh spawn（session={'续聊' if session_id else '新建'}）")
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=_dsh_env(),
        cwd=cwd or str(SCRIPT_DIR),
    )

    assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
    proc.stdin.write(task_text.encode("utf-8"))
    await proc.stdin.drain()
    proc.stdin.close()

    out_lines: list[str] = []
    err_lines: list[str] = []
    session_id_out: str | None = session_id
    texts: list[str] = []
    final_text: str | None = None
    turn_reason: dict | None = None

    async def read_stdout() -> None:
        nonlocal session_id_out, final_text, turn_reason
        async for raw in proc.stdout:
            for line in raw.decode("utf-8", errors="replace").splitlines():
                line = line.strip()
                if not line:
                    continue
                out_lines.append(line)
                try:
                    evt = json.loads(line)
                except json.JSONDecodeError:
                    continue
                etype = evt.get("type")
                if etype == "session" and evt.get("sessionId"):
                    session_id_out = evt["sessionId"]
                    log("✓", f"DSH 会话: {session_id_out}")
                elif etype == "text" and evt.get("text"):
                    texts.append(evt["text"])
                elif etype == "final":
                    final_text = (evt.get("text") or "").strip()
                elif etype == "status" and evt.get("phase") == "turn_end":
                    turn_reason = evt.get("reason") or {}

    async def read_stderr() -> None:
        async for raw in proc.stderr:
            for line in raw.decode("utf-8", errors="replace").splitlines():
                if line.strip():
                    err_lines.append(line.strip())

    try:
        await asyncio.wait_for(
            asyncio.gather(read_stdout(), read_stderr(), proc.wait()),
            timeout=timeout,
        )
    except asyncio.TimeoutError:
        proc.kill()
        raise RuntimeError(f"DSH 任务超时（{timeout}s）：{task_text[:50]}")

    if final_text:
        return final_text, session_id_out

    # 无 final：构造错误信息回发（turn_end reason 优先，其次 stderr 尾部）
    if turn_reason and turn_reason.get("kind") in ("error", "cancelled"):
        err = (turn_reason.get("error") or {})
        msg = err.get("message") or turn_reason.get("message") or json.dumps(turn_reason, ensure_ascii=False)
        return f"[DSH 任务失败] {msg}", session_id_out

    joined = "".join(texts).strip()
    if joined:
        return joined, session_id_out

    detail = err_lines[-3:] if err_lines else []
    detail_txt = " | ".join(d for d in detail if not _is_noise(d))
    raise RuntimeError(
        f"DSH 无输出（session={session_id_out}）"
        + (f"：{detail_txt[:200]}" if detail_txt else "")
    )


# ── 多轮会话映射（sender AID → DSH sessionId） ──

def load_sessions() -> dict:
    if SESSION_MAP_FILE.exists():
        try:
            return json.loads(SESSION_MAP_FILE.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            return {}
    return {}


def save_sessions(mapping: dict) -> None:
    try:
        SESSION_MAP_FILE.write_text(
            json.dumps(mapping, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    except OSError as exc:
        log("⚠", f"会话映射写入失败: {exc}")


# ═══════════════════════════════════════════════════════════════
# 主流程：fastaun 收信 → DSH headless 处理 → 回发
# ═══════════════════════════════════════════════════════════════

async def run(args: argparse.Namespace) -> int:
    from aun_core import AIDStore, AUNClient
    from aun_core.logger import NullLogger

    log("▶", "dsh-probe ⇄ DSH(DeepSeek Harness headless) 双向桥")
    log("▶", f"AID={args.aid}  slot={args.slot}  工作目录={args.cwd or SCRIPT_DIR}")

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
    stats = {"received": 0, "forwarded": 0, "failed": 0, "images": 0}
    sessions = load_sessions()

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

        # ── 图片消息：下载 → 回发确认 + 元数据（DSH 图片注入待验证） ──
        if is_image_payload(payload) or ptype == "image":
            stats["images"] += 1
            print()
            log("🖼", f"收到图片消息  from={sender}  seq={msg.get('seq')}  encrypted={msg.get('encrypted')}")
            log("  ", "─" * 60)
            log("  ", describe_image_payload(payload))
            log("  ", "─" * 60)

            await send_text(sender, "✅ 已收到图片（DSH 桥当前版本先回显元数据，图片注入待验证）。")

            saved = await download_image(client, payload, DOWNLOAD_DIR)
            if not saved:
                await send_text(sender, "❌ 图片下载失败。")
                return

            meta = image_meta(payload)
            summary = (
                f"📎 图片元数据\n"
                f"  文件: {meta['filename'] or '-'}\n"
                f"  类型: {meta['content_type'] or '-'}\n"
                f"  大小: {meta['size_bytes'] or '-'} bytes\n"
                f"  SHA256: {(meta['sha256'][:16] + '…') if meta['sha256'] else '-'}\n"
                f"  本地: {saved}"
            )
            await send_text(sender, summary)
            return

        text = human_text(msg, args.show_control)
        if text is None:
            return
        log("📩", f"收到消息 from={sender}: {text[:80]}")

        # 该发送者已有会话 → 续聊；否则新建
        session_id = (sessions.get(sender) or {}).get("session_id")
        try:
            reply, new_session = await dsh_send(
                text,
                session_id=session_id,
                cwd=args.cwd,
                timeout=args.timeout,
            )
            if new_session and new_session != session_id:
                sessions[sender] = {"session_id": new_session, "cwd": args.cwd or str(SCRIPT_DIR)}
                save_sessions(sessions)
                log("✓", f"已绑定会话 {sender} → {new_session}")
            log("✓", f"DSH 回复: {reply[:120]}")
        except Exception as exc:
            log("✗", f"DSH 处理失败: {type(exc).__name__}: {exc}")
            reply = f"[DSH 桥接失败] {type(exc).__name__}: {exc}"
            stats["failed"] += 1

        await send_text(sender, reply)

    # 消息串行队列：单 worker 依次消费，保证同会话注入顺序正确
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

    # 启动可达性问候：默认发给 leiliang（用户手机 evolapp），--greet '' 可禁用
    if args.greet:
        greet_text = "✅ dsh 桥已启动，可达性确认：DSH \u2194 evolapp 链路正常。现在可以给我发消息了。"
        try:
            res = await client.call("message.send", {
                "to": args.greet, "payload": {"type": "text", "text": greet_text},
            })
            ok = isinstance(res, dict) and res.get("status") in ("delivered", "sent", "ok")
            log("📤" if ok else "⚠", f"可达性问候 → {args.greet}  (status={res.get('status') if isinstance(res, dict) else res})")
        except Exception as exc:
            log("✗", f"可达性问候发送失败: {type(exc).__name__}: {exc}")

    worker_task = asyncio.create_task(queue_worker())
    log("▶", "桥接常驻中：手机 evolapp 发消息 → DSH headless 处理 → 回复原路返回。Ctrl-C 退出。")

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
    log("■", f"正在断开...（收到 {stats['received']} 条，其中图片 {stats['images']} 张；转发 {stats['forwarded']} 条，失败 {stats['failed']} 条）")
    try:
        await client.close()
    except Exception:
        pass
    store.close()
    log("■", "已退出")
    return 0


async def self_test(task: str, timeout: float) -> int:
    """不连 fastaun，直接验证 DSH 后端：spawn → 任务 → 回复。"""
    print(f"[{ts()}] ▶ DSH 后端自检: {task!r}", flush=True)
    try:
        reply, sid = await dsh_send(task, session_id=None, cwd=None, timeout=timeout)
        print(f"[{ts()}] ✓ DSH 回复: {reply}", flush=True)
        print(f"[{ts()}] ✓ Session: {sid}", flush=True)
        return 0
    except Exception as exc:
        print(f"[{ts()}] ✗ 自检失败: {type(exc).__name__}: {exc}", flush=True)
        return 1


def main() -> int:
    parser = argparse.ArgumentParser(description="dsh-probe ⇄ DSH(DeepSeek Harness headless) 双向桥")
    parser.add_argument("--aid", default=DEFAULT_AID)
    parser.add_argument("--slot", default=DEFAULT_SLOT, help="消费 slot（与 llprobe-watch 分离）")
    parser.add_argument("--peer", default=DEFAULT_PEER)
    parser.add_argument("--greet", default=GREET_AID, help="启动后向该 aid 发送可达性问候（默认 leiliang.agentid.cn；--greet '' 禁用）")
    parser.add_argument("--cwd", default=None, help="DSH 工作目录（session cwd），默认脚本目录")
    parser.add_argument("--timeout", type=float, default=DSH_TIMEOUT, help="单次 DSH 任务超时秒数")
    parser.add_argument("--self-test", nargs="?", const="请只回复四个字：你好DSH",
                        metavar="TASK", help="只验证 DSH 后端（不连 fastaun）")
    parser.add_argument("--show-control", action="store_true", help="控制类消息也交给 DSH 处理")
    args = parser.parse_args()

    try:
        if args.self_test is not None:
            return asyncio.run(self_test(args.self_test, args.timeout))
        return asyncio.run(run(args))
    except KeyboardInterrupt:
        print()
        log("■", "已中断")
        return 0


if __name__ == "__main__":
    sys.exit(main())

