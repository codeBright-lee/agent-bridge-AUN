# DSH Chrome 插件

此插件通过本机 Google Chrome 的 CDP 操作 DSH 网页，聊天消息和回复保留在网页会话历史中。需要 Linux、Google Chrome、Node.js 22 及以上版本和可访问的 DSH 网页。

启动 Chrome 时指定本机调试端口 `9232`，并使用第三个虚拟桌面。Chrome 必须以 `--remote-debugging-address=127.0.0.1 --remote-debugging-port=9232` 启动。插件不会关闭或重启已有浏览器。网页需已登录；令牌只保存在浏览器会话中，不要放进插件配置。

默认连接 `http://100.103.16.41:64220/` 页面，只按 origin 和路径精确选择标签页，并忽略查询参数。可通过 `pageUrlPrefix` 修改目标网页地址，通过 `cdpPort` 修改调试端口。插件只连接一个符合条件的标签页；匹配到多个时会报错。插件会复用 DSH 网页现有的会话输入框和历史状态；页面结构不兼容时会报错，不会改用其它页面。
