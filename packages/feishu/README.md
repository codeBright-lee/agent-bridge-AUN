# 飞书通道插件

可通过管理接口创建飞书机器人：

1. `POST /api/plugins/feishu/setup/begin`，响应中的 `url` 即飞书授权 URL。
2. 用户打开 URL 完成授权。
3. 轮询 `POST /api/plugins/feishu/setup/poll`，提交第一步返回的 `device_code`；完成后插件会保存 `app_id/app_secret`。
4. 重载飞书插件，插件通过长连接接收文本消息，并将消息转发到已启动的本地 Agent 插件。

也可以直接配置飞书开放平台应用的 `app_id` 和 `app_secret`。通过配置中的 `agent_plugin` 或管理界面的绑定功能指定目标 Agent。

飞书应用需要开启机器人能力和接收消息事件权限。插件默认使用飞书中国区 API，可通过 `api_base` 指定其他区域地址。
