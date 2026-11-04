# 豆包图片回传修复发布记录

## 范围与版本

| 项目 | 结果 |
| --- | --- |
| npm 包 | `agent-bridge-doubao` |
| 上一正式版本 | `1.0.39` |
| 发布前 main / .246 | 均为 `1.0.39` |
| 发布前 .225 测试版本 | `1.0.41` |
| 本次正式版本 | `1.0.42` |
| 实际构建源码 | main 提交 `8ce1d36dd0555f02924be6e10a0ef7121c6ebdcb` |
| 正式附注标签 | `agent-bridge-doubao@1.0.42`，指向上述源码提交 |
| npm 发布时间 | `2026-11-04T04:52:01.393Z`，北京时间 12:52:01 |

本次只发布豆包插件，不发布 daemon、AUN 或其他插件；主工作区其他未提交改动未进入构建工作树。该独立包没有单独锁文件，已同步包清单、两份插件清单及运行时版本。

## 故障与变更

`.225` 已生成图片，但旧下载规则仅接受 `p数字-flow-imagex-sign.byteimg.com`，错误拒绝实际返回的 `p6-flow-sign.byteimg.com`，导致图片未传到 AUN 对话。原因不是工作目录。

共享下载入口的图片域名规则改为 `/(?:^|\.)byteimg\.com$/i`，兼容主域及任意子域，不固定分片或 `flow`、`imagex`、`sign` 前缀。保留 HTTPS、端口、凭据、重定向、大小、MIME 和图片字节校验。回归覆盖主域、嵌套子域、不同前缀和外域拒绝。

与上一正式 `1.0.39` 实际 tarball 比较，248 个文件中仅以下 4 个变化，没有删除文件：`package.json`、`plugin.json`、`dist/src-ts/plugins/doubao/cdp-client.js`、`dist/src-ts/plugins/doubao/index.js`。`index.js` 除版本变化外，还包含 main 已有的 `be6d541` 桌面程序缺失错误分类修正。

## 发布前验证

在准确源码的独立构建工作树完成：

- 完整 `npm test`：1236 项，1231 通过、0 失败、5 项跳过。
- 豆包下载、桌面程序缺失和升级专项：16 项，15 通过、0 失败、1 项跳过。
- `npm run build:packages`、`node scripts/publish-packages.mjs --only=agent-bridge-doubao`、`npm pack --dry-run`、`git diff --check` 通过。
- 已实际打包、隔离安装并实例化入口，清单、schema、捆绑 yaml 依赖和 248 个文件路径符合预期。
- 同一候选 tarball 在 `.225` 完成真实豆包生图、自动上传、AUN 图片消息及说明回传；接收端下载 PNG 538684 字节，SHA-256 为 `8a878f58a9e34abbd1f0f3142439574d97f1858c6a87a04fc4ae2b6be72fbb9c`。

完整测试的 5 个跳过项均为 Linux 无法运行的 Windows 专项：重复桌面进程清理、端口归属查询不可用时的升级保留、向导自定义安装目录、向导旧后台隔离、卸载后台停止；专项中的跳过项为同一个端口归属测试。本轮未运行会影响主机安装入口或进程的 Windows 向导和卸载测试。

## npm 正式包复核

发布的是上述已验收 tarball，没有重新构建同版本产物。npm 官方 registry 的版本与 `latest` 均为 `1.0.42`，正式 tarball 下载复核一致：

```text
sha512-tbfkZ4QM4WmEhYVv3NG3QbEil2d9vrhfGkZGCq/buFfhpRDVpRPZG1EJdHYZk6v9BuXuhR+PwdtCp2JrQx0NKQ==
```

SHA-1：`675d7fa15467f54fb02b59126278271914c3d12a`。官方 registry 包再次在新隔离目录实际安装、加载、实例化，版本、schema、安装锁中的官方来源和 integrity 均通过，248 个文件 SHA-256 与候选包逐项一致。

`.225` 初次按包名安装因 npm 聚合元数据传播延迟返回 `ETARGET`；版本元数据和官方 tarball 已可读取。检查失败安装仅留下空缓存后，使用经校验的官方 registry tarball 地址安装成功，没有重复发布或修改持久 npm 配置。

## .225 正式包验收

正式包通过现有 `/api/plugins/doubao/update` 加载，最终为 `1.0.42`、`ready`。实际运行目录的安装锁来源为官方 registry tarball，integrity 一致；全部 248 个发布文件与正式包一致。

正式包真实 AUN 验证于北京时间 12:54:08—12:55:03 完成：

- 测试身份 `devproj.agentid.cn` 向 `doubaooa.agentid.cn` 发起新生图请求；thread 为 `doubao-image-142-registry-2edd4300-4d20-4763-830a-f2a313c0d193`。
- 请求消息 `m-b7a9211a559342d2bf3250325ad69ed2`；图片消息 `m-9b52f5d19acc4c6b88501cf5f20aa56d`；说明消息 `m-bb9b2bba62e14ab6a6516431085e5348`。
- 接收端实际下载 `image/png`，865346 字节，SHA-256 为 `73ee0cb606084073435785e377d9d25b4c869f26b45f46baa24c9b24e6323651`，与附件声明一致；目视核验为白底蓝圆图片。
- 同一请求的服务端日志依次确认“FS 标准附件上传完成”“附件消息已发送”“图片说明已发送”“任务处理完成”。SDK 内联读取的 65536 字节限制由现有下载票据回退处理，完整文件下载成功。
- 升级和验证前后 32 个豆包进程 PID 完全一致，daemon PID 始终为 `23412`；豆包和 AUN 配置文件 SHA-256 未变。没有启动、停止或重启桌面程序或 daemon，没有修改系统环境和工作目录。

## 证据与边界

- [正式发布、registry 安装、.225 文件与进程核对、真实 AUN 结果](../verification/2026-11-04-doubao-1.0.42-release.json)
- [前一轮候选 1.0.41 的根因定位和实机证据](../verification/2026-11-04-doubao-image-domain-225.md)

本次验证图片生成及回传；未重新验收视频、其他文件类型或其他 CDN 根域，未部署 `.246`。平台签名 URL 自身失效仍会被平台拒绝，本次没有改变其有效期规则。
