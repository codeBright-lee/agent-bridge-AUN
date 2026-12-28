# DSH Chrome 插件

## 安装与源码

通过 Google Chrome CDP 连接 DSH 网页，需要 Linux、已登录的图形桌面和 Chrome。Windows 用户使用 [DSH 桌面插件](../dsh/README.md)。先安装 Node.js 22.16 或更高版本及 npm，在 Linux 终端执行：

```bash
# 检查 Node.js 环境。
node --version
npm --version

# 安装已经构建的后台；不会安装 Chrome 或 DSH 网页服务。
npm install -g agent-bridge-aun@latest --registry=https://registry.npmjs.org

# 前台启动后台；保持此终端运行，在第二个终端继续配置。
aba start
```

在第二个终端查询后台健康地址：

```bash
# 确认后台已经启动；默认地址为 http://127.0.0.1:26107。
aba address --json
```

若后台尚未安装 ABWeb，可在本机通过 HTTP 安装并启动管理页面。下例假定前一步确认端口为 `26107`，其它端口需按真实输出替换；已有 ABWeb 时跳过安装：

```bash
# 下载并校验管理页面插件。
curl --fail-with-body -H 'Content-Type: application/json' -d '{"packageName":"agent-bridge-abweb"}' http://127.0.0.1:26107/api/plugins/install

# 启动管理页面插件。
curl --fail-with-body -X POST http://127.0.0.1:26107/api/plugins/abweb/start
```

打开本机 `http://127.0.0.1:26107/abweb/`，在“插件设置”按需安装 `agent-bridge-auncore`、`agent-bridge-manager`、`agent-bridge-dsh-chrome`。在 DSH Chrome 的配置中填写自己的 `pageUrlPrefix`，再启动插件；需要 AUN 通信时继续配置身份、Owner 及关联。插件已经存在时选择升级，不重复安装。

[npm 包](https://www.npmjs.com/package/agent-bridge-dsh-chrome)；实现源码在 [src-ts/plugins/dsh-chrome/](../../src-ts/plugins/dsh-chrome/)。源码开发在仓库根目录运行 `npm ci`、`npm run build:packages`；不在此包目录单独编译。

## 使用说明

此插件通过本机 Google Chrome 的 CDP 操作 DSH 网页，聊天消息和回复保留在网页会话历史中。需要 Linux、Google Chrome、Node.js 22 及以上版本和可访问的 DSH 网页。

插件会先连接本机调试端口 `9232`；端口不可用时，会在当前桌面会话启动带调试参数的 Chrome，并复用专用用户目录。Linux 下启动会继承当前桌面的 IBus 会话，确保中文输入可用。插件不会关闭已有浏览器。网页需已登录；令牌只保存在浏览器会话中，不要放进插件配置。

默认打开 `http://100.103.16.41:64220/` 页面，只按 origin 和路径精确选择标签页，并忽略查询参数。可通过 `pageUrlPrefix` 修改目标网页地址，通过 `cdpPort` 修改调试端口。插件只连接一个符合条件的标签页；匹配到多个时会报错。插件会复用 DSH 网页现有的会话输入框和历史状态；页面结构不兼容时会报错，不会改用其它页面。

## 远端任务 Ability

DSH Chrome 声明 `agent/task/run`、`agent/task/recent`、`agent/task/read`、`agent/task/switch` 和 `agent/task/new`。所有能力都要在 AUN 中由 Provider Owner 选择发布，并对每次调用逐次确认；安装或升级不会自动公开。

`agent/task/run` 参数为 `{"task":"需要执行的自然语言任务"}`。未选择任务时保持原行为，在独立新会话中执行；先调用 `switch` 或 `new` 后，同一 Provider 与认证 Peer 的后续 `run` 会继续该任务，并返回 `text` 与真实 `sessionId`。`recent`、`read`、`switch`、`new` 的行为与 DSH 桌面版一致，但 Chrome 只能读取当前网页活动任务，不能读取主机上的 DSH 持久化日志。选择只在插件实例内保存，重载后清除；不同 Provider 或 Peer 互相隔离。

本接口仅交付文字。若后端产生图片或文件，结果会提示尚未通过 Ability 交付；原有聊天附件入口仍可用。
