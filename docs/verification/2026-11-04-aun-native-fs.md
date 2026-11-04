# AUN 原生 FS 本地验收

日期：2026-11-04

分支：`feat/personal-assistant-extensions`

## 验收结果

本次实现提供 AUN 原生 FS 执行器和 `mab fs` / `mab aun fs` 入口；AUN 私聊仅兼容一条完整的 `ec fs` 文本，不执行 shell。个人助理的远端文件读取和 Ability 消息、派活调用已迁移到宿主注入的受限 AUN 服务。

文件传输由本机 CLI 读取或写入本地文件，使用独立认证 HTTP 通道，最多 32 MiB、60 秒，校验 SHA-256，下载默认不覆盖。文本和图片附件仍走既有 AUN Storage 附件引用流程。

## 本地验证

- `npm test`：1293 项，1288 通过、5 项 Windows 专用测试跳过、0 失败；其中包含完整 `build:packages`。
- `npm run build:packages`：通过；AUN 包的 `yaml@2.9.1` 直接依赖已同步至 `package.json` 和 `package-lock.json`。
- 在 `packages/aun` 目录运行 `npm pack --dry-run`：通过，输出 23 个包文件，包含 FS 执行器、命令解析、传输和 Peer 消息模块。
- FS、消息兼容、Peer 账本、二进制传输、CLI、个人助理远端 Ability 和派活专项：151 项通过、0 失败。
- 新增 HTTP 206 回归：先观察到测试按预期失败，再将公开读取收紧为只接受 HTTP 200；允许的 Storage 下载重定向、拒绝非允许主机和 authoritative 对象校验均有测试覆盖。
- `git diff --check`：通过。

5 项跳过测试都依赖 Windows 进程、端口或安装环境，本次运行环境为 Linux。

## 已知限制

- AUN 私聊兼容入口只读匿名公开文件正文；元数据、目录查询和群空间正文读取未开放给远端消息。写入、删除、ACL、token 和挂载变更只提示 Owner 使用本机管理入口。
- `mab fs cp` 本机文件传输仅支持个人 AUN Storage；群空间不支持此二进制传输。
- FS 命令是否可执行仍受当前 SDK 后端能力限制；未支持的组合返回 `UNSUPPORTED`。
- SDK 没有 Peer 请求查询 API。个人助理的请求状态来自本地持久账本；消息发送成功只代表 pending/unknown，不等于远端执行完成。Ability 结果须匹配身份、设备及契约关联字段，并通过结果 schema 校验。
- 派活状态显示本地任务关联和已收到的回复，不提供对端 thread/history，也不从普通文本回复推断完成。

## 未执行项

- 未在 `.246` 做 AUN 真机读文件、Peer Ability discover/call 或 WorkBuddy 闭环测试；本轮没有部署本次构建。
- 未执行隔离安装、registry 复核或发布。`npm pack --dry-run` 仅检查打包清单，不证明安装后加载或真实通信正常。
- 因未完成真机与发布门槛，不据此认定远端 AID 的 ACL、公开性、Owner 授权或真实 SDK 服务兼容已经验收。
