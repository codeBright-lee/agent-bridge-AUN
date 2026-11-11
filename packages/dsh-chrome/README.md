# DSH Chrome 插件

此插件通过本机 Google Chrome 的 CDP 操作 DSH 网页，聊天消息和回复保留在网页会话历史中。需要 Linux、Google Chrome、Node.js 22 及以上版本和可访问的 DSH 网页。

插件会先连接本机调试端口 `9232`；端口不可用时，会在当前桌面会话启动带调试参数的 Chrome，并复用专用用户目录。Linux 下启动会继承当前桌面的 IBus 会话，确保中文输入可用。插件不会关闭已有浏览器。网页需已登录；令牌只保存在浏览器会话中，不要放进插件配置。

默认打开 `http://100.103.16.41:64220/` 页面，只按 origin 和路径精确选择标签页，并忽略查询参数。可通过 `pageUrlPrefix` 修改目标网页地址，通过 `cdpPort` 修改调试端口。插件只连接一个符合条件的标签页；匹配到多个时会报错。插件会复用 DSH 网页现有的会话输入框和历史状态；页面结构不兼容时会报错，不会改用其它页面。

## 远端任务 Ability

DSH Chrome 声明 `agent/task/run`、`agent/task/recent`、`agent/task/read`、`agent/task/switch` 和 `agent/task/new`。所有能力都要在 AUN 中由 Provider Owner 选择发布，并对每次调用逐次确认；安装或升级不会自动公开。

`agent/task/run` 参数为 `{"task":"需要执行的自然语言任务"}`。未选择任务时保持原行为，在独立新会话中执行；先调用 `switch` 或 `new` 后，同一 Provider 与认证 Peer 的后续 `run` 会继续该任务，并返回 `text` 与真实 `sessionId`。`recent`、`read`、`switch`、`new` 的行为与 DSH 桌面版一致，但 Chrome 只能读取当前网页活动任务，不能读取主机上的 DSH 持久化日志。选择只在插件实例内保存，重载后清除；不同 Provider 或 Peer 互相隔离。

本接口仅交付文字。若后端产生图片或文件，结果会提示尚未通过 Ability 交付；原有聊天附件入口仍可用。
