# ABWeb 通道高度修复与 .246 验收

- 源码提交：`fc53da2`。测试主机：`molian@192.168.31.246`（`DESKTOP-HANKUMD`）。
- 前次提交 `1111ba4` 没有处理原生 `<details>` 的 `::details-content` 内部容器，外层虽已占满窗口，iframe 仍只得到默认的 150px 高度；前次 HTTP 摘要核对不能证明布局正确。
- 修复为内部内容容器设置纵向 flex，传递剩余高度；iframe 保留 430px 最小高度，空间不足时由页面滚动。
- 新增真实 Chrome 布局回归，覆盖 1920×1100、1280×900、620×1100 窗口的折叠、展开、重新折叠及 Channel 关闭隐藏。修复前均因 iframe 只有 150px 失败，修复后通过。
- `npm test`（包含包构建）：1484 项，1477 通过、7 跳过、0 失败；跳过的是当前 Linux 环境不适用的 Windows 进程与安装器用例。最终 ABWeb 布局与静态资源专项 9 项通过，`git diff --check` 通过。

## 部署与真机检查

- 只替换现有 `agent-bridge-abweb@1.0.21` 安装目录的 `dist/src-ts/plugins/abweb/public/style.css`；未发布 npm、改动其他插件或重启后台。
- 新 CSS 的本地、远端文件及实际 HTTP 响应 SHA-256 均为 `2ebb11db1380907bf7c38c3189cfb0239f60f19de9cf7466ebfe1f51765bd6a3`。
- HTTP 200，健康接口返回 `status: ok`、13 个插件；26107 仍只有原监听进程 PID `10028`。
- 在 `.246` 的独立无头 Edge `156.0.4314.58` 中打开实际 `http://127.0.0.1:26107/abweb/`，通过页面原有脚本加载真实 AUN iframe，仅收起前三个区块。
- 1920×1000 视口中，iframe 顶部 457px、底部 958px、高度 501px，距视口底部 42px；实际截图确认 AUN 表格显示多行并在内部滚动。
- 真机截图保存在 `.246` 的 `C:\Users\molian\AppData\Local\Temp\abweb-channel-layout-fc53da2.png`，同时取回本地 `/tmp/abweb-channel-layout-fc53da2.png`；未操控用户已有浏览器窗口或发送聊天消息。

## 备份与边界

- 本次覆盖前的 CSS 备份：`C:\Users\molian\AppData\Roaming\agent-bridge\state\backups\abweb-channel-layout-20261109-fc53da2\style.css`，为前次 150px 问题版本。
- 前次部署前的原始 CSS 仍在 `C:\Users\molian\AppData\Roaming\agent-bridge\state\backups\abweb-channel-layout-20261109-1111ba4\style.css`。若需恢复原始 430px 布局，将此文件复制回现有 ABWeb 的 `dist/src-ts/plugins/abweb/public/style.css`，无需重启后台。
- 本次为指定主机静态资源测试补丁，包版本仍为 1.0.21，后续正式插件升级会替换该文件；未创建 npm 发布标签。
