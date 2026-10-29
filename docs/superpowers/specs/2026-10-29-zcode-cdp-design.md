# ZCode 桌面 CDP 插件设计

## 目标和范围

新增 `zcode` Agent 插件，在已开启 Chrome DevTools Protocol（CDP）的 ZCode 桌面端发送文本并返回本轮最终回复。支持独立 npm 包和内置插件发现，默认端口 `9231`，端口解析复用 `resolveRuntimePort`。

本次支持聊天、健康检查、逻辑会话绑定，以及通过现有 AUN 通道关联 AID、接收 peer 文本并回复原话题。独立包发布到 npmjs，凭据使用 main 原工作目录中被 Git 忽略的 `.env`。

## 已确认的桌面结构

指定主机 `m2lih@192.168.31.141` 运行 Windows 版 ZCode。真机 CDP 页面标题为 `ZCode`，输入框是 `[data-testid="v4-composer-input"]` 的 Lexical 编辑器，发送按钮为 `[data-testid="v4-composer-send"]`。

主任务面板为 `[data-testid="v4-pane-shell-workspace-main"]`，原生会话标识位于 `v4-session-pane-workspace-main` 的 `data-session-id`；首页的 `draft` 不作为真实会话 ID。时间线通过 `data-row-id` 标识行，用户正文为 `data-v4-user-input-collapsible-content`，助手正文为 `group/assistant-row` 下的 `data-conversation-selectable`。工具和思考行不作为最终正文。

## 架构和请求流程

`ZcodePlugin` 复用 `WorkbuddyPlugin` 的串行队列、逻辑会话持久化和切换校验，注入独立的 `ZcodeCdpClient`。专用客户端只处理 ZCode 的 CDP 连接、输入、原生会话和回复读取，WorkBuddy 的 CDP 客户端保持原有行为。

1. 读取本机 CDP `/json` 并选择 ZCode 页面，建立带超时和断线清理的 WebSocket。
2. 检查主任务输入框、草稿、正在运行的任务和可见错误；有草稿或正在生成时拒绝操作。
3. 新逻辑会话通过桌面新建任务入口进入空白首页，发送后绑定真实会话 ID；已有绑定通过侧栏原生任务恢复。
4. 发送端先核对逻辑会话预期的原生任务（新任务必须仍为空白），使用 `Input.insertText` 输入；点击发送的同一表达式再次核对文本和任务。
5. 记录发送前的行 ID，确认新增用户行的正文匹配请求，仅收集该用户行之后新增的助手行。
6. 原生任务不得在等待期间切换；确认所属 `side-pane-full-view-host` 的 `data-running=false`、助手反馈按钮出现、页面停止生成且助手正文连续两次轮询相同后才返回。查询行完成后会移除，不作为结束条件。
7. CDP 协议错误、页面 JS 异常、断线、发送校验失败或超时均返回错误；已经提交的任务不自动重发，也不自动停止桌面任务。
8. 失败后保留原有原生任务绑定，下一次请求必须重新恢复或校验；取消的排队请求不创建或切换任务。

AID 关联使用平台通用 schema 与 `mab aun create/bind` 流程，消息入口、去重、peer 和话题隔离、加密回复均复用 AUN 通道。

## 文件和注册

- `src-ts/plugins/zcode/index.ts`：清单、配置、队列与逻辑会话委托入口。
- `src-ts/plugins/zcode/cdp-client.ts`：ZCode v4 DOM 适配、CDP 通信和原生任务操作。
- `packages/zcode` 和 `plugins/zcode`：独立包、清单和 schema，能力为 `chat` 与 `health`。
- `scripts/build-packages.mjs`：复制 ZCode 和复用的 WorkBuddy 运行时依赖；发布脚本纳入新包预检。
- `tests-ts/zcode-plugin.test.ts`、`tests-ts/zcode-cdp.test.ts`：目标匹配、插件委托、真实 DOM 快照、草稿保护和回复边界回归。
- 现有固定插件列表测试纳入 `zcode`，README 给出交互桌面启动方法。

## 真机验收和限制

从交互桌面会话启动 ZCode 并传入 `--remote-debugging-port=9231`；Windows SSH 直接启动可能落入会话 0，不能将端口短暂可达视为桌面可用。验收使用指定主机的回环 CDP，可经 SSH 转发或在远端隔离目录运行插件。

验证必须包含实际安装包首次发送和同一逻辑会话续聊，以及 peer AID → 绑定 AID → ZCode → peer 的两轮加密收发，检查唯一暗号、健康状态和原生会话绑定。发布前完成完整测试、包构建、预检、内容检查、隔离安装和真机验收；发布后核对 registry 完整性并重新安装验证。单元测试不能代替真实消息闭环。

ZCode 改版可能需要更新选择器。历史绑定恢复会按原生任务 ID 展开侧栏的“显示更多”列表；仍找不到任务时保留原绑定且不创建替代任务。附件不在本次范围内。超时后用户需检查桌面状态再决定是否重试。

## 权限选择补丁

ZCode 的权限 UI 使用 `button[data-permission-option-kind]` 与 `role=listbox`，不是标准 dialog。选项容器的前一兄弟节点包含权限说明和命令预览。React 以权限请求 ID 为 key 创建面板；客户端为 DOM 节点记录随机标识，防止同文案的新权限复用旧选择。

检测到原轮权限时先返回编号选项，保存逻辑会话、原生任务、原始用户消息及发送前行 ID。复用 WorkBuddy 的选项格式与数字解析。下一条同会话消息可选择编号或完整标签；聚焦只改变选中项，下一次 CDP 调用重新核对任务、面板和用户轮次后点击。选择不作为新聊天发送。其他 peer、话题或新人工用户消息不能确认原权限。连续权限分别回传，最终仍按原轮完成标记读取正文。

等待上下文仅保存在运行中的客户端；重载后有权限面板时拒绝新发送，用户需先从桌面处理。仅支持现有按钮选项，不添加自动批准、自由文本审批或问卷协议。
