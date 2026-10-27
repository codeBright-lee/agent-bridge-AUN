# Claude Code CLI 插件

独立安装：`npm install agent-bridge-claude-cli@latest`。通过 abweb 的插件安装功能也可安装。

先在 daemon 所在用户下安装并登录 `claude`，然后在 abweb 配置已存在的绝对工作目录 `cwd`。可指定 `executablePath`，默认从 PATH 查找；`timeoutMs` 默认 240000。保存并启动后，在 AUN 或飞书通道关联本插件。

使用 CLI 本地默认模型及权限，不传模型覆盖或跳过审批参数。每对通道来源独立续聊，`/new` 开始新会话。停止仅终止本插件启动的任务；不关闭用户手动打开的 CLI。

目前支持文本，不支持附件传输和原生历史浏览。后台与用户终端的运行帐号或环境不一致时，需要为后台用户配置 CLI 登录、PATH 和目录权限。
