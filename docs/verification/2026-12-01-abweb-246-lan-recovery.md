# .246 ABWeb 局域网访问恢复

2026-12-01，北京时间。用户反馈后台恢复后 ABWeb 网页仍不可用，本轮完成实际访问排查、启动配置修正及浏览器验收。

## 原因

11:16:38，.246 本机访问 `/abweb/`、`/abweb/app.js`、`/abweb/style.css` 均为 HTTP 200，ABWeb `1.0.31` 为 `ready`。但 TCP 26107 仅监听 `127.0.0.1`，从开发机访问 `http://192.168.31.246:26107/abweb/` 连接被拒绝。

原 `mab` 计划任务直接执行 Node.js 的 `cli.js start`，使用后台默认本机监听，未经过项目 `start-mab.ps1` 中的局域网监听及令牌初始化；`.mab/token.txt` 当时也不存在。此前仅检查本机健康接口，遗漏了局域网页面验收。

## 修正

复用已经提交的 `start-mab.ps1`，来源提交 `047f8ab`，文件 SHA256：`3604f6fb0836a1da98482be86388e77c9358727c6ee7fc4189696ca0007a87d0`。复制后在 .246 核对摘要一致，保存为：

```text
C:\Users\molian\AppData\Local\mu-agent-bridge\start-mab.ps1
```

仅将原计划任务动作改为 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<上述路径>" -Run`。移除两份任务 XML 的 Actions 节点后逐字比较相同，身份、登录触发器、无限时长及其它任务设置均保留。

原任务 XML 备份为：

```text
C:\Users\molian\AppData\Local\mu-agent-bridge\task-backups\mab-before-lan-web-20261201-111839-360.xml
```

通过本机 `/api/shutdown` 正常关闭原 PID `23596`，等待退出后启动原计划任务。11:18:47 新后台 PID `38320` 健康为 `ok`，监听 `0.0.0.0:26107`，任务状态 `Running`、时限 `PT0S`。脚本在本机生成并加载管理令牌，没有输出或提交令牌值，没有关闭认证或修改防火墙。

## 真机与浏览器验证

开发机直接通过局域网访问，不使用 SSH 转发：

| 请求 | 结果 |
| --- | --- |
| `/abweb/` | HTTP 200，标题“mab 管理” |
| `/abweb/app.js` | HTTP 200，48,077 字节 |
| `/abweb/style.css` | HTTP 200，7,670 字节 |
| 未登录 `/api/health` | HTTP 401，管理认证保留 |

使用独立临时 Chrome 浏览器访问 `http://192.168.31.246:26107/abweb/`，通过 .246 本机取得一次性配置码，在页面正常配对登录。配置码和登录令牌均未写入核验记录。

- 页面显示“服务运行中 · 18 个插件”，真实插件表为 18 行，无页面错误提示。
- AUN iframe 地址为 `/abweb/channels/aun`，标题“AUN 设置”，加载真实身份及关联信息，显示“17 个已连接 AID”。
- 一级标签及 AUN、飞书通道标签可以切换；刷新后仍保持登录。
- 浏览器 JavaScript 异常为 0。临时浏览器与用户数据目录已清理，没有提交配置、改绑身份或向桌面发送消息。

11:20:51 最终回读：PID 仍为 `38320`，计划任务仍为上述脚本动作，监听仍为 `0.0.0.0:26107`；ABWeb、AUN 和五个巡检插件均为 `ready`，AUN 已连接。

## 本地验证与范围

`node --test dist/tests-ts/abweb-plugin.test.js dist/tests-ts/abweb-login.test.js dist/tests-ts/control-server.test.js` 共 45 项全部通过；`git diff --check` 通过。

本轮为 .246 既有启动配置修正，复用已提交脚本，没有修改或发布 npm 包，没有运行完整 npm 测试或包构建，没有升级其它主机。本轮没有重复五目标模型请求，也未修复此前 Codex 旧结果卡死缺陷；没有将本次网页可用性验收视为长期稳定性证明。
