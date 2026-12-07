#!/usr/bin/env python3
"""
llprobe-bridge：fastaun 消息 ⇄ 本地豆包会话 双向桥

闭环：手机 evolapp → fastaun 长连接收到消息 → CDP 注入本地豆包会话
（chat/completion + SSE 取回复）→ 回复文本经 fastaun 发回给发送者。

图片：收到 fastaun image 消息（payload 只带元数据）→ storage.create_download_ticket
拿 URL → 下载到 scripts/llprobe-downloads/ 落盘。豆包侧图片消息注入格式待打通。

依赖：fastaun（aun_core）、aiohttp（均装在 Windows Store Python 的 user site）。

用法：
    py -3.13 scripts/llprobe-bridge.py                 # 常驻
    py -3.13 scripts/llprobe-bridge.py --conv 38444077470485762  # 指定豆包会话
    py -3.13 scripts/llprobe-bridge.py --cdp-port 9226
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
DOWNLOAD_DIR = SCRIPT_DIR / "llprobe-downloads"

DEFAULT_AID = "llprobe.agentid.cn"
DEFAULT_SLOT = "llprobe-bridge"
DEFAULT_PEER = "leiliang.agentid.cn"

# 豆包侧（agentcp 机器实测参数；web_id 运行时动态提取）
CDP_HOST = "127.0.0.1"
CDP_PORT = int(os.environ.get("DOUBAO_CDP_PORT", "9227"))
DEFAULT_CONV = "38444077470485762"        # 测试会话"问候"；不存在时可换当前会话
BOT_ID = "7338286299411103781"
DEVICE_ID = "2750296938275162"
FP = "verify_2750296938275162"
TEA_UUID = "2750296938275162"
RUNTIME_VERSION = "3.37.7"
PC_VERSION = "2.30.4"

CHAT_URL_TEMPLATE = (
    "https://www.doubao.com/chat/completion"
    "?aid=582478&channel=win&chromium_version=147.0.7727.149"
    "&client_platform=pc_client&device_id={device_id}&device_platform=web"
    "&doubao_device_platform=desktop&doubao_pc_version={pc_version}"
    "&fp={fp}&language=zh&pc_version={pc_version}"
    "&pkg_type=release_version&real_aid=582478&region=CN&runtime=web"
    "&runtime_version={runtime_version}&samantha_web=1&sys_region=CN"
    "&tea_uuid={tea_uuid}&tz_name=Asia%2FShanghai&use-olympus-account=1"
    "&version_code=20800&web_id={web_id}&web_platform=desktop&web_tab_id={web_tab_id}"
)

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
# 链路已验证（llprobe2-image.py）：payload 顶层含 type=image / width / height /
# object_key / sha256 / owner_aid / bucket；下载 = storage.create_download_ticket
# 拿 URL → HTTP GET；上传 = storage.put_object（≤64KB inline）或
# create_upload_session + HTTP PUT + complete_upload。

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
    """提取 payload 里的第一个附件（兼容 attachments 列表 / attachment 字典 / 顶层字段三种形态）。"""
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
    """从 object_key 推断 owner_aid（下载别人的 object 必须带 owner_aid）。
    chat/<aid>/images/... → 第二段；<aid.domain>/... → 第一段（含域名时）。"""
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
    """从 storage 下载图片，返回本地保存路径（支持 attachments 列表 / attachment 字典 / 顶层字段）。"""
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
        meta = image_meta(payload)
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


async def upload_image(client, file_path: str) -> dict | None:
    """把本地图片上传到 storage，返回 image payload（供 message.send 使用）。"""
    path = Path(file_path)
    if not path.exists():
        log("✗", f"文件不存在: {file_path}")
        return None

    data = path.read_bytes()
    size = len(data)
    sha256 = hashlib.sha256(data).hexdigest()
    mime = mimetypes.guess_type(str(path))[0] or "image/jpeg"
    if not mime.startswith("image/"):
        log("✗", f"不支持的文件类型: {mime}（只接受 image/*）")
        return None

    object_key = f"llprobe/{sha256[:16]}_{path.name}"
    log("…", f"上传图片 {path.name} ({size} bytes, {mime}) → {object_key}")

    owner_aid = ""
    bucket = ""
    try:
        if size <= 64 * 1024:
            result = await client.call("storage.put_object", {
                "object_key": object_key,
                "content": base64.b64encode(data).decode(),
                "content_type": mime,
                "is_private": False,
                "overwrite": True,
            })
            log("✓", f"inline 上传成功: {result.get('object_key')} ({result.get('size_bytes')} bytes)")
            owner_aid = result.get("owner_aid") or ""
            bucket = result.get("bucket") or ""
        else:
            session_res = await client.call("storage.create_upload_session", {
                "object_key": object_key,
                "size_bytes": size,
                "content_type": mime,
                "overwrite": True,
            })
            upload_url = session_res.get("upload_url")
            if not upload_url:
                log("✗", f"create_upload_session 没有返回 upload_url: {session_res}")
                return None

            async with aiohttp.ClientSession() as http:
                resp = await http.put(upload_url, data=data,
                                      headers={"Content-Type": mime})
                if resp.status not in (200, 204):
                    body = await resp.text()
                    log("✗", f"HTTP PUT 失败 {resp.status}: {body[:200]}")
                    return None

            result = await client.call("storage.complete_upload", {
                "object_key": object_key,
                "size_bytes": size,
                "sha256": sha256,
                "is_private": False,
                "overwrite": True,
            })
            log("✓", f"ticket 上传成功: {result.get('object_key')} ({result.get('size_bytes')} bytes)")
            owner_aid = result.get("owner_aid") or session_res.get("owner_aid") or ""
            bucket = result.get("bucket") or session_res.get("bucket") or ""

    except Exception as exc:
        log("✗", f"上传失败: {type(exc).__name__}: {exc}")
        return None

    att = {
        "object_key": object_key,
        "content_type": mime,
        "filename": path.name,
        "sha256": sha256,
        "size_bytes": size,
    }
    if owner_aid:
        att["owner_aid"] = owner_aid
    if bucket:
        att["bucket"] = bucket
    return {
        "type": "image",
        "content_type": mime,
        "filename": path.name,
        "sha256": sha256,
        "size_bytes": size,
        "attachment": att,
    }


# ═══════════════════════════════════════════════════════════════
# 豆包侧：CDP 注入 + SSE 取回复（页面上下文 fetch，应用包装层自动签名）
# ═══════════════════════════════════════════════════════════════

async def find_chat_target(port: int, conv: str) -> str:
    """从 /json 找到 conversation_id 对应的 chat 页面 target，返回其 webSocketDebuggerUrl。"""
    url = f"http://{CDP_HOST}:{port}/json"
    async with aiohttp.ClientSession() as session:
        async with session.get(url) as resp:
            targets = await resp.json()
    for t in targets:
        if t.get("type") == "page" and f"/chat/{conv}" in (t.get("url") or ""):
            return t["webSocketDebuggerUrl"]
    # 兜底：取任意 chat 页面（URL 含 doubao-chat/chat）
    for t in targets:
        if t.get("type") == "page" and "/chat/" in (t.get("url") or ""):
            return t["webSocketDebuggerUrl"]
    raise RuntimeError(f"找不到 conversation_id={conv} 的 chat 页面 target（/json 共 {len(targets)} 个 target）")


def _build_inject_js(conv: str, text: str, bot_id: str,
                     last_section_id: str = "", last_message_index: int | None = None,
                     agent_mode: int = 2, image_url: str | None = None) -> str:
    """构造在页面上下文执行的注入 JS：fetch chat/completion + 解析 SSE，返回回复文本。

    agent_mode=1：普通对话模板（ll197 已验证结构）。
    agent_mode=2：豆包办公 agent 模式模板（本机捕获结构）。
    image_url 非空时：图片消息（block_type=10052，image_ori.url 指向外部可访问 URL），
    并强制 agent_mode=2（本机实测：发图请求必须走 agent 模板，即使是对话会话）。
    """
    import uuid as _uuid

    def u() -> str:
        return str(_uuid.uuid4())

    gtp = {
        "runtime_type": 0,
        "agent_task_param": {},
        "agent_task_param_change": {"runtime_changed": False, "device_changed": False, "sandbox_auth_type_changed": False},
        "project_id": "",
        "need_modify_conversation": False,
    }

    if image_url:
        agent_mode = 2  # 发图强制 agent 模板（实测结构）
        ext = {
            "agent_mode": "2", "use_deep_think": "0",
            "general_task_param": json.dumps(gtp, separators=(",", ":")),
            "collection_id": "", "is_finish": "1", "commerce_credit_config_enable": "0",
        }
        content_block = {
            "block_type": 10052,
            "content": {
                "attachment_block": {
                    "attachments": [{
                        "type": 1,
                        "identifier": u(),
                        "image": {
                            "name": text or "image.png",
                            "uri": "",
                            "image_ori": {"url": image_url, "width": 0, "height": 0,
                                          "format": "png", "url_formats": {}},
                        },
                        "parse_state": 0, "review_state": 1,
                        "upload_status": 1, "progress": 100, "src": "",
                    }]
                },
                "pc_event_block": "",
            },
            "block_id": u(),
            "parent_id": "",
            "meta_info": [],
            "append_fields": [],
        }
    elif agent_mode == 1:
        ext = {"agent_mode": "1", "use_deep_think": "0", "is_finish": "1"}
        content_block = {
            "block_type": 10000,
            "content": {"text_block": {"text": text, "icon_url": "", "icon_url_dark": "", "summary": ""}, "pc_event_block": ""},
            "block_id": u(),
            "parent_id": "",
            "meta_info": [],
            "append_fields": [],
        }
    else:
        ext = {
            "agent_mode": "2", "use_deep_think": "0",
            "general_task_param": json.dumps(gtp, separators=(",", ":")),
            "collection_id": "", "is_finish": "1", "commerce_credit_config_enable": "0",
        }
        content_block = {
            "block_type": 10000,
            "content": {"text_block": {"text": text, "icon_url": "", "icon_url_dark": "", "summary": ""}, "pc_event_block": ""},
            "block_id": u(),
            "parent_id": "",
            "meta_info": [],
            "append_fields": [],
        }

    payload = {
        "client_meta": {
            "conversation_id": conv,
            "bot_id": bot_id,
            "last_section_id": last_section_id,
            "last_message_index": last_message_index,
            "local_permissions": [
                {"permission_name": "ACCESS_COARSE_LOCATION", "status": 1},
                {"permission_name": "ACCESS_FINE_LOCATION", "status": 1},
                {"permission_name": "ACCESS_BACKGROUND_LOCATION", "status": 1},
            ],
        },
        "messages": [{
            "local_message_id": u(),
            "content_block": [content_block],
            "message_status": 0,
        }],
        "option": {
            "send_message_scene": "", "create_time_ms": int(datetime.now().timestamp() * 1000),
            "collect_id": "", "is_audio": False, "answer_with_suggest": False,
            "agent_mode": agent_mode, "tts_switch": False, "need_deep_think": 0,
            "click_clear_context": False, "from_suggest": False, "is_regen": False,
            "is_replace": False, "is_from_click_option": False, "is_from_click_softlink": False,
            "disable_sse_cache": False, "select_text_action": "", "is_select_text": False,
            "resend_for_regen": False, "scene_type": 0, "unique_key": u(), "start_seq": 0,
            "need_create_conversation": False, "regen_query_id": [], "edit_query_id": [],
            "regen_instruction": "", "no_replace_for_regen": False, "message_from": 0,
            "shared_app_name": "", "shared_app_id": "",
            "sse_recv_event_options": {"support_chunk_delta": True},
            "support_lazy_fetch_stream": True, "is_ai_playground": False, "is_old_user": True,
            "general_task_param": gtp,
            "recovery_option": {"is_recovery": False, "req_create_time_sec": int(datetime.now().timestamp()), "append_sse_event_scene": 0},
            "message_storage_type": 0, "related_deleted_message_ids": {}, "connector_info_list": [],
            "model_config": {"model_item_key": "0", "model_extra_params": {}, "reasoning_effort": 5},
            "aggregate_params": {
                "mention_skill_list": "[]", "mention_plugin_list": "[]", "mention_ext": "[{}]",
                "conversation_mode": "", "mode_id": "1", "model_item_key": "0",
                "agent_mode": str(agent_mode), "reasoning_effort": "5", "provider_id": "",
            },
        },
        "user_context": [],
        "ext": ext,
    }

    url_tpl = CHAT_URL_TEMPLATE.format(
        device_id=DEVICE_ID, fp=FP, tea_uuid=TEA_UUID,
        runtime_version=RUNTIME_VERSION, pc_version=PC_VERSION,
        web_id="__WEB_ID__", web_tab_id="__WEB_TAB_ID__",
    )
    js = r"""
(() => {
  window.__bridge_res__ = null;
  const __p = new Promise((resolve) => {
    const MAX_MS = 60000;
    const started = Date.now();
    let web_id = '';
    let web_tab_id = '';
    try {
      for (const e of performance.getEntriesByType('resource')) {
        try {
          const u = new URL(e.name);
          if (u.host !== 'www.doubao.com') continue;
          if (!web_id && u.searchParams.get('web_id')) web_id = u.searchParams.get('web_id');
          if (!web_tab_id && u.searchParams.get('web_tab_id')) web_tab_id = u.searchParams.get('web_tab_id');
          if (web_id && web_tab_id) break;
        } catch(_) {}
      }
    } catch(_) {}
    if (!web_id) web_id = '7689385646880933426';
    if (!web_tab_id) web_tab_id = '98f6fc8e-a1f7-4585-aa08-89b9a10aa451';
    const url = __URL_TEMPLATE__.replace('__WEB_ID__', web_id).replace('__WEB_TAB_ID__', web_tab_id);
    const body = __BODY__;
    const candidates = [];
    const events = [];
    let ackMeta = null;
    let actualUrl = '';
    let briefReply = '';
    // 重叠去重合并：STREAM_CHUNK 与 CHUNK_DELTA 常携带相同/重叠的增量文本，直接拼接会重复
    const mergeTail = (acc, t) => {
      if (!t) return acc;
      if (acc.endsWith(t)) return acc;
      const n = Math.min(acc.length, t.length);
      let max = 0;
      for (let k = 1; k <= n; k++) if (acc.endsWith(t.slice(0, k))) max = k;
      return (max >= 4) ? acc + t.slice(max) : acc + t;
    };
    const finish = (ok, reason) => {
      // 必须在解析完成后计算（candidates 是异步填充的；提前 reduce 只会得到空串）
      const merged = candidates.reduce(mergeTail, '');
      resolve(JSON.stringify({
      ok, reason,
      reply: (merged || briefReply || '').trim(),
      web_id: web_id,
      used_url: url.slice(0, 180),
      actual_url: actualUrl.slice(0, 700),
      actual_has_ms: actualUrl.indexOf('msToken=') !== -1,
      actual_has_bogus: actualUrl.indexOf('a_bogus=') !== -1,
      ack_meta: ackMeta,
      events: events.slice(0, 60),
      }));
    };
    // 模拟真实客户端的自定义请求头（捕获自本机真实请求）
    const trace = '04-' + Array.from({length:1}, () => {
      const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
      return hex(16) + hex(16);
    })[0] + '-00129188c889f5f6-01';
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'include',
      body
    }).then(async (r) => {
      events.push('http ' + r.status);
      try { actualUrl = r.url; } catch(_) {}
      if (!r.ok) { let t=''; try { t = await r.text(); } catch(_){} finish(false, 'http ' + r.status + ' ' + t.slice(0,300)); return; }
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const pump = () => {
        reader.read().then(({ value, done }) => {
          if (done || Date.now() - started > MAX_MS) { finish(candidates.length > 0 || briefReply.length > 0, 'stream_end'); return; }
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
            const ev = (block.match(/^event: (.+)$/m) || [])[1] || '';
            const data = (block.match(/^data: (.+)$/m) || [])[1] || '';
            if (ev === 'STREAM_CHUNK' && data) {
              try {
                const j = JSON.parse(data);
                const texts = [];
                // tts_content 是唯一全程覆盖文本增量的字段（text_block.text 只覆盖前半段、
                // CHUNK_DELTA 只覆盖后半段时，段落间内容仅在 tts_content）。
                // 注意：同一 STREAM_CHUNK 里 text_block.text 与 tts_content 内容相同，
                // 两者都提取会产生双份候选导致合并误吞——只取 tts_content。
                const tts = (j.patch_op || []).map(p => p.patch_value && p.patch_value.tts_content)
                  .filter(t => typeof t === 'string' && t.length > 0)
                  .join('');
                if (tts) candidates.push(tts);
              } catch(_) {}
            } else if (ev === 'CHUNK_DELTA' && data) {
              try {
                const j = JSON.parse(data);
                if (typeof j.text === 'string') candidates.push(j.text);
              } catch(_) {}
            } else if (ev === 'STREAM_MSG_NOTIFY' && data) {
              try {
                const j = JSON.parse(data);
                const blocks = (j.content && j.content.content_block) || (j.data && j.data.content && j.data.content.content_block) || [];
                for (const b of blocks) {
                  const t = b.content && b.content.text_block && b.content.text_block.text;
                  if (typeof t === 'string') candidates.push(t);
                }
              } catch(_) {}
            } else if (ev === 'SSE_ACK' || ev === 'FULL_MSG_NOTIFY' || ev === 'SSE_REPLY_END') {
              events.push(ev + (data ? '|' + data.slice(0, 400) : ''));
              if (data && ev === 'SSE_REPLY_END') {
                try {
                  const j = JSON.parse(data);
                  const fin = j.msg_finish_attr || (j.data && j.data.msg_finish_attr);
                  if (fin && fin.brief) briefReply = fin.brief;
                } catch(_) {}
              }
              if (data && (ev === 'SSE_ACK' || ev === 'FULL_MSG_NOTIFY')) {
                try {
                  const j = JSON.parse(data);
                  // SSE_ACK: ack_client_meta.section_id + query_list[0].message_index 是会话游标
                  const acm = j.ack_client_meta || (j.data && j.data.ack_client_meta);
                  const ql = j.query_list || (j.data && j.data.query_list);
                  const q0 = Array.isArray(ql) && ql.length ? ql[0] : null;
                  if (acm && q0) {
                    ackMeta = {
                      last_section_id: acm.section_id || '',
                      last_message_index: q0.message_index,
                      message_id: q0.message_id || q0.question_id || '',
                    };
                  }
                } catch(_) {}
              }
            } else if (ev) {
              events.push(ev + (data ? '|' + data.slice(0, 120) : ''));
            }
          }
          pump();
        }).catch(e => finish(candidates.length > 0 || briefReply.length > 0, 'stream_err ' + e.message));
      };
      pump();
    }).catch(e => finish(false, 'fetch_err ' + e.message));
    setTimeout(() => finish(candidates.length > 0 || briefReply.length > 0, 'timeout'), MAX_MS + 2000);
  });
  __p.then(v => { window.__bridge_res__ = v; }).catch(e => { window.__bridge_res__ = { ok: false, reason: 'js_err ' + String(e).slice(0, 300) }; });
  return 'started';
})()
""" ""
    js = js.replace("__URL_TEMPLATE__", json.dumps(url_tpl))
    js = js.replace("__BODY__", json.dumps(json.dumps(payload, ensure_ascii=False)))  # 双重序列化: body 必须是 JS 字符串, 否则发成 [object Object] -> 710020202
    return js


async def doubao_send(conv: str, text: str, cdp_port: int, bot_id: str,
                      last_section_id: str = "", last_message_index: int | None = None,
                      agent_mode: int = 2, image_url: str | None = None):
    """注入消息到豆包会话，返回 (回复文本, ack_meta 游标)。

    image_url 非空时以图片消息（block_type=10052）注入；否则以文本消息注入。
    ack_meta 含服务端确认的 last_section_id / last_message_index，用于多轮游标维护。
    """
    ws_url = await find_chat_target(cdp_port, conv)
    js = _build_inject_js(conv, text, bot_id, last_section_id, last_message_index, agent_mode, image_url)
    async with aiohttp.ClientSession() as session:
        async with session.ws_connect(ws_url, timeout=180) as ws:
            # 不 await promise（长回复会触发 Promise was collected），JS 已把结果挂到 window.__bridge_res__
            await ws.send_json({
                "id": 1,
                "method": "Runtime.evaluate",
                "params": {"expression": js, "awaitPromise": False, "returnByValue": True},
            })
            # 等 started 响应
            while True:
                msg = await ws.receive(timeout=30)
                if msg.type != aiohttp.WSMsgType.TEXT:
                    if msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                        raise RuntimeError("CDP WS closed/error")
                    continue
                data = json.loads(msg.data)
                if data.get("id") == 1:
                    if "error" in data:
                        raise RuntimeError("CDP error: " + json.dumps(data["error"], ensure_ascii=False))
                    break
            # 轮询 window.__bridge_res__（发一个等一个，结果可能是 JSON 字符串）
            deadline = asyncio.get_event_loop().time() + 180
            while True:
                if asyncio.get_event_loop().time() > deadline:
                    raise RuntimeError("等待豆包回复超时（180s）")
                await ws.send_json({
                    "id": 100,
                    "method": "Runtime.evaluate",
                    "params": {"expression": "window.__bridge_res__", "returnByValue": True},
                })
                msg = await ws.receive(timeout=60)
                if msg.type == aiohttp.WSMsgType.TEXT:
                    data = json.loads(msg.data)
                    if data.get("id") == 100:
                        res = data.get("result", {}).get("result", {}).get("value")
                        if res is None:
                            continue
                        if not isinstance(res, str):
                            continue
                        try:
                            parsed = json.loads(res)
                        except json.JSONDecodeError:
                            return str(res), None
                        if not parsed.get("ok"):
                            raise RuntimeError(
                                f"注入失败: {parsed.get('reason')} actual={parsed.get('actual_url','')} "
                                f"used={parsed.get('used_url','')} (events={parsed.get('events')})"
                            )
                        reply = (parsed.get("reply") or "").strip()
                        if not reply:
                            raise RuntimeError(f"豆包未返回文本: events={parsed.get('events')}")
                        return reply, parsed.get("ack_meta")


async def upload_and_get_url(client, file_path: str) -> str | None:
    """上传本地文件到 storage，返回可被豆包服务端直接访问的下载 URL。"""
    up = await upload_image(client, file_path)
    if not up:
        return None
    att = first_attachment(up)
    key = att.get("object_key") or up.get("object_key")
    if not key:
        log("✗", "上传结果没有 object_key")
        return None
    ticket_params = {"object_key": key}
    if att.get("owner_aid"):
        ticket_params["owner_aid"] = att["owner_aid"]
    if att.get("bucket"):
        ticket_params["bucket"] = att["bucket"]
    try:
        ticket = await client.call("storage.create_download_ticket", ticket_params)
        url = ticket.get("download_url") or ticket.get("url")
        if not url:
            log("✗", f"create_download_ticket 没有 download_url: {ticket}")
            return None
        log("✓", f"图片可访问 URL: {url}")
        return url
    except Exception as exc:
        log("✗", f"create_download_ticket 失败: {type(exc).__name__}: {exc}")
        return None


# ═══════════════════════════════════════════════════════════════
# 主流程：fastaun 收信 → 豆包处理 → 回发
# ═══════════════════════════════════════════════════════════════

async def run(args: argparse.Namespace) -> int:
    from aun_core import AIDStore, AUNClient
    from aun_core.logger import NullLogger

    log("▶", "llprobe ⇄ 豆包 双向桥")
    log("▶", f"AID={args.aid}  slot={args.slot}  豆包会话={args.conv}  CDP端口={args.cdp_port}")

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
    # 会话游标：首次用启动值（默认 0/空即由服务端定位），注入成功后用 ack_meta 更新
    cursor = {"last_section_id": args.last_section, "last_message_index": args.last_index}
    loop = asyncio.get_running_loop()

    async def handle(msg: dict) -> None:
        sender = msg.get("from") or "?"
        payload = payload_of(msg)
        ptype = msg.get("payload_type") or payload.get("type") or ""
        if ptype in CONTROL_TYPES and not args.show_control:
            return
        stats["received"] += 1

        # ── 图片消息：下载 → 上传到 storage → 注入豆包会话（看图）→ 回发豆包回复 ──
        if is_image_payload(payload) or ptype == "image":
            stats["images"] += 1
            print()
            log("🖼", f"收到图片消息  from={sender}  seq={msg.get('seq')}  encrypted={msg.get('encrypted')}")
            log("  ", "─" * 60)
            log("  ", describe_image_payload(payload))
            log("  ", "─" * 60)

            async def send_text(text: str) -> None:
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

            # ① 确认文本（先确认消息收发链路）
            await send_text("✅ 已收到图片，正在交给豆包看图…")

            # ② 下载图片到本地
            saved = await download_image(client, payload, DOWNLOAD_DIR)
            if not saved:
                await send_text("❌ 图片下载失败，无法交给豆包。")
                return

            # ③ 上传到 storage，拿豆包服务端可访问的 URL
            img_url = await upload_and_get_url(client, saved)
            if not img_url:
                await send_text("❌ 图片上传失败，无法交给豆包。")
                return

            # ④ 注入豆包会话（图片消息），等回复
            try:
                log("…", f"→ 注入豆包会话 {args.conv}（图片）...")
                reply, ack = await doubao_send(
                    args.conv, Path(saved).name, args.cdp_port, BOT_ID,
                    cursor["last_section_id"], cursor["last_message_index"],
                    agent_mode=2, image_url=img_url,
                )
                if ack:
                    if ack.get("last_section_id"):
                        cursor["last_section_id"] = ack["last_section_id"]
                    if ack.get("last_message_index") is not None:
                        cursor["last_message_index"] = ack["last_message_index"]
                log("✓", f"豆包看图回复: {reply[:120]}")
            except Exception as exc:
                log("✗", f"豆包看图处理失败: {type(exc).__name__}: {exc}")
                reply = f"[豆包看图失败] {type(exc).__name__}: {exc}"
                stats["failed"] += 1

            # ⑤ 回发豆包回复
            await send_text(reply)
            return

        text = human_text(msg, args.show_control)
        if text is None:
            return
        log("📩", f"收到消息 from={sender}: {text[:80]}")
        try:
            log("…", f"→ 注入豆包会话 {args.conv} (cursor={cursor['last_section_id'] or '-'}/{cursor['last_message_index']}) ...")
            reply, ack = await doubao_send(
                args.conv, text, args.cdp_port, BOT_ID,
                cursor["last_section_id"], cursor["last_message_index"],
                agent_mode=args.mode,
            )
            if ack:
                if ack.get("last_section_id"):
                    cursor["last_section_id"] = ack["last_section_id"]
                if ack.get("last_message_index") is not None:
                    cursor["last_message_index"] = ack["last_message_index"]
            log("✓", f"豆包回复: {reply[:120]}")
        except Exception as exc:
            log("✗", f"豆包处理失败: {type(exc).__name__}: {exc}")
            reply = f"[豆包桥接失败] {type(exc).__name__}: {exc}"
            stats["failed"] += 1
        try:
            res = await client.call("message.send", {
                "to": sender,
                "payload": {"type": "text", "text": reply},
            })
            ok = isinstance(res, dict) and res.get("status") in ("delivered", "sent", "ok")
            if ok:
                stats["forwarded"] += 1
                log("📤", f"已回复 → {sender}  (status={res.get('status')})")
            else:
                log("✗", f"回发异常: {json.dumps(res, ensure_ascii=False)[:200]}")
        except Exception as exc:
            log("✗", f"回发失败: {type(exc).__name__}: {exc}")

    # 消息串行队列：单 worker 依次消费，保证同会话注入顺序与游标正确（并发注入会错乱上下文）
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

    # 启动自检：确认 CDP 注入通道可用
    try:
        ws_url = await find_chat_target(args.cdp_port, args.conv)
        log("✓", f"CDP 通道就绪: {ws_url}")
    except Exception as exc:
        log("⚠", f"CDP 通道暂不可用（消息仍会接收，但处理会失败）: {exc}")

    worker_task = asyncio.create_task(queue_worker())
    log("▶", "桥接常驻中：手机 evolapp 发消息 → 豆包会话处理 → 回复原路返回。Ctrl-C 退出。")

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


def main() -> int:
    parser = argparse.ArgumentParser(description="llprobe ⇄ 豆包 双向桥")
    parser.add_argument("--aid", default=DEFAULT_AID)
    parser.add_argument("--slot", default=DEFAULT_SLOT, help=f"消费 slot（默认 {DEFAULT_SLOT}，与 llprobe-watch 分离）")
    parser.add_argument("--peer", default=DEFAULT_PEER)
    parser.add_argument("--conv", default=DEFAULT_CONV, help="豆包会话 conversation_id")
    parser.add_argument("--cdp-port", type=int, default=CDP_PORT, help="豆包调试端口")
    parser.add_argument("--last-section", default="", help="会话游标 last_section_id（空=由服务端定位）")
    parser.add_argument("--last-index", type=int, default=None, help="会话游标 last_message_index（空=由服务端定位）")
    parser.add_argument("--mode", type=int, choices=[1, 2], default=1,
                        help="豆包注入模式：1=普通对话（默认，问候会话用），2=豆包工作 agent")
    parser.add_argument("--show-control", action="store_true", help="控制类消息也交给豆包处理")
    args = parser.parse_args()

    try:
        return asyncio.run(run(args))
    except KeyboardInterrupt:
        print()
        log("■", "已中断")
        return 0


if __name__ == "__main__":
    sys.exit(main())

