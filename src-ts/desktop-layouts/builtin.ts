import { LAYOUT_SCHEMA, parseLayoutProfile, sha256, type LayoutControl, type LayoutIdentity, type LayoutProfile } from "./profile";
import type { CachedLayoutCandidate } from "./sync";

/** 仅收录插件已有的固定定位；是否可用仍由各插件的原生身份及只读探测确认。 */
export function builtinLayoutCandidates(identity: LayoutIdentity): CachedLayoutCandidate[] {
  const controls: LayoutProfile["controls"][] = [];
  switch (identity.pluginId) {
    case "qwenwork":
      for (const input of [
        { attributes: { "data-voice-input-target": "chat-input", role: "textbox", contenteditable: "true" } },
        { attributes: { contenteditable: "true" }, classTokens: ["chat-input-editor-text"] },
      ] as LayoutControl[]) controls.push({ input, send: { tag: "button", attributes: { "aria-label": "发送消息" } }, stop: { tag: "button", attributes: { "aria-label": "停止生成" } },
        composer: { attributes: { "data-slot": "composer", "data-appearance": "hero" } }, message: { attributes: { "data-part-type": "text" } },
        "new-session": { tag: "button", attributes: { "aria-label": "新任务" } } });
      break;
    case "workbuddy": controls.push({ input: { attributes: { "data-slate-editor": "true", contenteditable: "true" } }, send: { tag: "button", attributes: { "aria-label": "发送" } } }); break;
    case "doubao":
      for (const testId of ["create_office_task_button", "create_conversation_button"]) controls.push({ input: { attributes: { "data-testid": "chat_input_input" } }, "new-session": { attributes: { role: "button" }, ancestor: { attributes: { "data-testid": testId } } } });
      break;
    case "dsh": case "dsh-chrome":
      for (const value of ["true", ""]) controls.push({ input: { attributes: { "data-composer-input": value, contenteditable: "true" } }, session: { attributes: { "data-conversation-content": "" } } });
      break;
    case "zcode": controls.push({ "zcode-workspace": { attributes: { "data-testid": "v4-pane-shell-workspace-main" } }, session: { attributes: { "data-testid": "v4-session-pane-workspace-main" } }, input: { attributes: { "data-testid": "v4-composer-input" } }, send: { attributes: { "data-testid": "v4-composer-send" } } }); break;
    case "chatgpt":
      for (const label of ["Send", "发送"]) controls.push({ input: { attributes: { "data-codex-composer": "true", contenteditable: "true" } }, send: { tag: "button", attributes: { "aria-label": label } } });
      break;
    case "feishu-desktop": controls.push({ input: { attributes: { "uia-class-name": "ProseMirror" } }, "new-session": { attributes: { "uia-control-type": "Button", "uia-name": "新工作任务 Ctrl J" } } }); break;
  }
  return controls.map(value => {
    // 本地来源独立标记，不能将内置控件冒充发布者的已验证远端记录。
    const bytes = new TextEncoder().encode(JSON.stringify({ schema: LAYOUT_SCHEMA, publisher_aid: "builtin.agentid.cn", identity, revision: 1, min_plugin_version: "0.0.0", controls: value }));
    const profile = parseLayoutProfile(bytes, "builtin.agentid.cn"), hash = sha256(bytes);
    return { profile, sha256: hash, source: "builtin", entry: { identity, path: `/${identity.pluginId}/${identity.desktopVersion}/r1/layout.json`, revision: 1, sha256: hash, size_bytes: bytes.byteLength, min_plugin_version: "0.0.0", status: "published", compatible_versions: [] } };
  });
}
