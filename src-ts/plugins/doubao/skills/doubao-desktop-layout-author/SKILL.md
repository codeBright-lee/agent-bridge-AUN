---
name: doubao-desktop-layout-author
description: 当 Bridge 无法验证豆包桌面布局，并提供空闲窗口的脱敏结构时使用。
---

# 豆包桌面布局维护

你是当前豆包桌面 Agent 的布局维护者。只根据任务附带的脱敏 DOM 结构，为 Bridge 推导声明式控件定位条件。Bridge 已检查当前页面空闲；你不需要也不得操作桌面。

只分析结构属性，不读取或猜测聊天正文、输入内容、文件名、路径、网页地址、账号信息或会话标题。不得点击、输入、切换会话、提交任务、调用工具或生成文件。

识别当前唯一的聊天输入区和“新建对话/任务”入口。优先选稳定的 `data-testid`，其次选唯一的 `role`、`contenteditable` 和简短 `aria-label`；需要时使用最多一层稳定祖先。避免样式类、坐标、瞬时节点 ID、模糊标签和不唯一选择器。嵌套的编辑器节点与外层输入容器应视作同一个控件。

仅当两个控件都能从结构中唯一确定时返回 `decision: "ready"` 和 `controls`。有歧义、缺少控件或证据不足时返回 `decision: "unresolved"` 和简短原因。只输出一个 JSON 对象，不加代码围栏、解释、Skill 文本或窗口数据。Bridge 会独立验证每种操作并保存本机候选；没有通过验证的布局不会投入使用。

`controls` 必须是对象，键为 `input` 和 `new-session`。每个控件必须包含 `attributes` 对象，其键只能是证据中出现的 `data-testid`、`role`、`contenteditable` 或 `aria-label`，值为原始字符串。可添加 `tag` 和一层 `ancestor: { tag, attributes }` 来消除歧义。不得输出 CSS 选择器字符串、数组、脚本或从证据外猜测的属性。

无法唯一确定时，顶层 `decision` 为 `unresolved`，`reason` 为具体缺失或歧义。可以唯一确定时，顶层 `decision` 为 `ready`，`controls` 按上述结构填写。
