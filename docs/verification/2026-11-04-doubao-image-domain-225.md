# 豆包图片域名兼容与 .225 实机验证

## 原因与规则

- `.225` 原任务 `m-032a24d6e7a24f04845ef34e02e87a6f` 在北京时间 2026-11-04 11:29:34 报“豆包图片地址无效”。旧版仅接受 `p数字-flow-imagex-sign.byteimg.com`，无法下载桌面本地电脑模式返回的 `p6-flow-sign.byteimg.com` 原图。不是工作目录错误。
- 本轮检索火山引擎官方[图片生成 API 文档](https://www.volcengine.com/docs/82379/1541523)，文档说明 `response_format=url` 返回图片下载链接，公开 API 的链接在生成后 24 小时内有效。本轮未找到桌面豆包完整、固定的图片 CDN 主机名规范，不能把该 API 的有效期或示例主机名当作桌面协议。
- 图片域名改用 `/(?:^|\.)byteimg\.com$/i`：接受主域和任意子域，不限制分片数字、`flow`、`imagex` 或 `sign` 等命名。HTTPS、凭据、端口、禁用重定向、大小限制、MIME 和图片字节校验沿用原逻辑。视频和普通文件 URL 规则未修改。
- 原历史中的一条签名 URL 实测 HTTP 403；豆包分享短链当前跳转的 URL 可下载。未把 403 的具体原因直接判定为过期，也未据此增加 URL 查询参数限制。

## 代码与包

- 修改共享下载入口 `downloadDoubaoArtifact`，调用方及产物提取逻辑不变；同步豆包包声明、两份插件清单及运行时版本为 `1.0.41`。该独立包没有单独锁文件。
- 基础源码提交：`be6d541c53cabdd3b884c33cb108f02a7f07c7be`；变更位于当前工作区，未提交或发布。
- 核对时 registry、`origin/main` 和 `.246` 的豆包均为 `1.0.39`，`.225` 为上一轮候选 `1.0.40`。
- 候选包 integrity：`sha512-9L6dGIzVtzm3+LWOz8aIbW/MtItklQRIFWAM7dQ4xEr/lSSfW9jRdmAyIy5geKTFO65i8n0+KDg3oj16+OPRfg==`。
- `npm pack --dry-run`、豆包发布预检、隔离实际安装及入口实例化通过；248 个包文件仅位于预期入口、清单、schema、README、dist 和捆绑 yaml 依赖路径。远端缓存及更新后运行目录全部 248 个文件的 SHA-256 与候选一致。

## 自动化验证

- 新增跨前缀、嵌套子域和主域回归：先在 `1.0.40` 规则下因“豆包图片地址无效”失败，修改后通过。示例子域用于验证放宽后的规则，不宣称每个示例都是线上实际 CDN。
- 完整 `npm test`：1241 项，1236 通过、0 失败、5 项 Windows 专项因 Linux 平台跳过。
- `npm run build:packages`、`node scripts/publish-packages.mjs --only=agent-bridge-doubao`、`git diff --check` 通过。

## .225 部署与实机闭环

- 通过现有 `/api/plugins/doubao/update` 加载本地候选包，未发布 npm。最终版本 `1.0.41`、状态 `ready`。
- 升级前后及生成验证后，32 个豆包进程 PID 一致，daemon PID 始终为 `23412`；豆包及 AUN 配置文件哈希未变。没有启动、停止或重启桌面程序或 daemon，也没有修改系统环境配置。
- `.225` 上新版本实际下载 `p6-flow-sign.byteimg.com` 图片成功：PNG，735983 字节，SHA-256 `4b83aa31f0c5b7740ae5a784c6c2e3f308b54a4c79f86706652ba190c4c793f1`。
- 首轮要求返回既有 `flowchart_clean.png`，模型仅回复文字，没有返回原生产物块；不计为自动回传通过。该成品上一轮已单独补发至原 thread，AUN 确认 `delivered`。
- 随后使用独立测试身份 `devproj.agentid.cn` 向 `doubaooa.agentid.cn` 发送简单白底蓝圆生图请求，真实走现有 daemon、豆包 CDP、图片下载和 AUN 插件的自动处理链。
- thread：`doubao-image-141-49439e83-290e-4ab5-ade4-93e7040a2ad9`；请求：`m-ff747b5692a443199c1ecf1f763b59d2`；标记：`DOUBAO_IMAGE_0b2c3d78`。
- 北京时间 12:38:38—12:38:39 日志依次记录“FS 标准附件上传完成”“附件消息已发送”（kind=image）“图片说明已发送”“任务处理完成”。
- 测试接收端收到图片消息 `m-b7ef54d5ff744993876c554287c30cf0` 和说明消息 `m-ae8f56d658a747058adfb9c738530309`，下载到 PNG 434895 字节，SHA-256 `587a79430d68422c801f0d4057b96f29718c2708cc70e52868c94f9b285bf3e7`，与消息附件声明一致。图片已目视核验为白底蓝圆。
- CDP 原任务结果确认包含本轮标记和 `p26-flow-imagex-sign.byteimg.com` 图片产物。SDK 读取时出现内联 65536 字节上限提示，现有下载票据回退成功，最终下载与哈希验证通过。

## 验收范围

本次确认 `.225` 新生图自动回传，以及两类已观察到的 byteimg 图片地址下载。没有重新验收视频、其他文件类型或其他 CDN 根域；没有承诺未来所有供应商域名都受覆盖，也没有更改平台签名 URL 的有效性。没有进行 npm 正式发布或创建发布标签。
