# DeepSeek Harness 插件

供 `mu-agent-bridge` 使用的 DSH 插件。安装：`npm install -g agent-bridge-dsh`。运行前需要在本机安装并配置 DeepSeek Harness。

1.0.6 起要求 `mu-agent-bridge >=1.0.35`，以确保新会话首轮标记传递到 DSH；旧核心发布包会把未创建的桥接会话标识当作已有 DSH 会话。

## 版本说明

1.0.6：支持统一附件输入及本轮 `present` 工具声明的文件、图片和视频回传。附件先写入隔离临时目录，并提供原样回传副本；模型须成功调用 `present` 才会发送。输出仅接受指定输出目录的直接子文件，任务结束后清理。默认 patch 会挂载 headless 原本未启用的 `present` 工具；自定义 `patchPath` 也需挂载 `@deepseek-ai/dsh-tool-present`。

文件内容由真实文件工具读取；图片理解取决于当前模型是否声明图片能力，当前默认 `deepseek-chat` 不应视为支持图片或视频理解。视频仍可按原字节复制回传，不提供图片或视频生成接口。

单个附件最多 32 MiB，每条最多 8 个、总计 64 MiB。回传文件保留已匹配原附件的 MIME，其他产物按图片签名或常见扩展名识别；未知类型使用 `application/octet-stream`。
