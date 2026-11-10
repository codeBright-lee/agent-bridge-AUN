# Hermes Desktop 插件

通过官方 Python 客户端连接同用户的 Hermes 本地 Gateway，支持健康检查、文本收发、新建与恢复会话。需要先安装官方 Hermes Desktop，并在相同用户下完成模型配置。插件复用 Hermes 的模型设置，不读取或另存模型 KEY。

Windows 默认安装根目录为 `%LOCALAPPDATA%\hermes`，其他系统为 `~/.hermes`；自定义安装可配置 `hermesHome` 和 `pythonPath`。Python 入口通过官方依赖管理器加载当前环境。网关鉴权复用官方同用户私有管道票据，不开放远程网关端口。

会话返回 Hermes 的真实 ID，保存该 ID 即可续聊；`newSession` 创建独立会话。暂不支持附件。任务按调用顺序执行，不自动批准工具或交互确认；需要确认时请在桌面操作。取消、卸载与超时只停止等待，已经提交的桌面任务可能继续运行；请在桌面检查，避免盲目重发。
