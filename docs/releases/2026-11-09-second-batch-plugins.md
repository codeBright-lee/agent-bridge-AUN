# 第二批五个插件发布记录（2026-11-09）

## 范围与版本

| npm 包 | 插件 ID | 上一正式版 | 本次版本 | 主要变更 |
| --- | --- | --- | --- | --- |
| `agent-bridge-chatgpt` | `chatgpt` | `1.0.13`（registry）/ `1.0.16`（main） | `1.0.17` | 任务能力接入 |
| `agent-bridge-doubao` | `doubao` | `1.0.48` | `1.0.49` | 原生任务与 CDP 修复 |
| `agent-bridge-qwenwork` | `qwenwork` | `1.0.35`（registry）/ `1.0.36`（main） | `1.0.37` | 任务能力接入 |
| `agent-bridge-workbuddy` | `workbuddy` | `1.1.42` | `1.1.43` | 任务能力接入 |
| `agent-bridge-zcode` | `zcode` | `1.0.17` | `1.0.18` | 任务能力接入 |

- 实际构建源码：`main` 的 `face630`（父提交 `563acd5`）。
- 发布前版本基线：npm registry（见上表）、`main`（同上）、`.246`（chatgpt `1.0.15-verify.20261105.1793863800325`、doubao `1.0.48`、qwenwork `1.0.36`、workbuddy `1.1.43-verify.20261106.6a2f4c7`、zcode `1.0.17`）、`.225`（doubao `1.0.48`、qwenwork `1.0.36`、workbuddy `1.1.42`、zcode `1.0.17`）。五个新版本均高于对应包的三个基线；`1.1.43` 高于 `.246` 上的 `1.1.43-verify.20261106.6a2f4c7`（正式版高于同号预发布）。
- `claude-cli` 与 `codex-cli` 今日只有 README 各 +4 行，没有代码改动，本轮不升版本、不发布。

## 变更

1. `chatgpt`、`qwenwork`、`workbuddy`、`zcode` 接入统一任务能力（`agent-task-ability.ts` 相关），README 同步补充说明。
2. `doubao` 带原生任务与 CDP 客户端修复（`cdp-client.ts`、`native-task.ts`、`index.ts`），README 同步更新。
3. 版本号同步到 `packages/<id>/package.json`、`packages/<id>/plugin.json`、`plugins/<id>/plugin.json` 与 `src-ts/plugins/<id>/index.ts` 运行时清单。

## 发布物

| npm 包 | SHA-512（registry `dist.integrity`） | tarball SHA-256 |
| --- | --- | --- |
| `agent-bridge-chatgpt@1.0.17` | `sha512-SVim4GiSenX2k0IGsaWo7+C7cVlEM1MUwTLhNLbe63uu8fs9KTU/d+IukDumTpeH8uGP4bU9Xxid1uLoSiKo4w==` | `229afadc745bb9c21fe14fd62e446387500220697adb19a129089a71c01acfbe` |
| `agent-bridge-doubao@1.0.49` | `sha512-LDP1zqg/5Xly+ytxRENUSsbNjf7DQbC5l1VWREUcI7QhFcP52DSURkxdNczLQbRLuRm6p1f895DktsfGkrRmNg==` | `30ab1500a7ad8120f49cee6c9bfaec453f6086cc55403fb98baf8922678d6ed8` |
| `agent-bridge-qwenwork@1.0.37` | `sha512-ZAnrq9Iz6iKcnx5+MNUOBS2MSs0D576KC0RIyrAwU2BVS+rRHoG69VqBx8EPKIPRuh7+PEPBu572mTgBXBq7hw==` | `534ffb3e7ade915423d95dad4c0075374fa89c3ea3e0d9c5245e3017593072c0` |
| `agent-bridge-workbuddy@1.1.43` | `sha512-js6St3UjKDYG1qs/rz+ENNNsUTonAKRcHQMZCDjA5/3NOCJbJjcbkyTimoXNFopnsJjnONoKCqaA7C8GjHTUYQ==` | `5c654587989aaf59e5907f1549f89b84c0c063ebe36d98070eeca241c5613c53` |
| `agent-bridge-zcode@1.0.18` | `sha512-3qXwIKqxqGlgf8Q8vn9bqxXw0W3fE5UUOmjOq+zpqGjE7GDFMXHWvkSZBbtSSEZu/SxcIo9LwIZOid13mgzllA==` | `4ebea2e0471112f1003165b4b22e37e588fe6324555d62e3361f2cf8ad117780` |

五个本地候选 tarball 的 SHA-512 与 registry `dist.integrity` 逐字节一致，`.246` 验收使用同一批 tarball。

## 本地验证

- 完整 `npm test`：1538 项，1531 通过、7 跳过、0 失败。7 项跳过仍为仅限 Windows 的进程树清理、端口归属、安装向导与 DSH 路径识别用例。
- `npm run build:packages` 通过；版本一致性脚本逐包核对包声明、两份清单与编译后运行时清单，12 个插件全部一致。
- 发布预检 14 个包全部通过；`git diff --check` 通过。
- 隔离目录安装 registry 精确版本后，五个包的入口加载、清单与运行时清单复核通过。

## `.246` 真机验收

2026-11-09 20:20–20:30（北京时间），在 `molian@192.168.31.246` 完成：

1. 用本地候选 tarball 预置下载缓存（依赖内嵌到包目录，沿用上一批的处理方式），经标准升级 API 逐个升级：`doubao 1.0.49`、`qwenwork 1.0.37`、`workbuddy 1.1.43`、`zcode 1.0.18` 返回 `ready`；`chatgpt 1.0.17` 包已更新但插件状态为 `failed`。
2. 健康检查：`doubao` `ready`（`adapter=doubao`、`cdp=true`）、`qwenwork` `ready`（`cdpPort=9228`、`httpPort=17893`、`restarts=0`）、`workbuddy` `ready`（`transport=cdp`）、`zcode` `ready`（`transport=cdp`）。
3. `chatgpt` 的失败原因为 `DESKTOP_EXECUTABLE_NOT_FOUND`：该机未安装 ChatGPT.exe / Codex.exe，桌面 CDP 连接超时后回退也找不到可执行文件。升级流程按设计把这种情况当作环境缺失处理，包本身已更新到 `1.0.17`，属既有环境限制，不是本次代码问题。

## npm 结果

五个包均已发布并复核 `latest`：

- `agent-bridge-chatgpt`：`1.0.13` → `1.0.17`
- `agent-bridge-doubao`：`1.0.48` → `1.0.49`
- `agent-bridge-qwenwork`：`1.0.35` → `1.0.37`
- `agent-bridge-workbuddy`：`1.1.42` → `1.1.43`
- `agent-bridge-zcode`：`1.0.17` → `1.0.18`

发布后 `qwenwork`、`zcode` 的公开查询短暂仍返回旧版本，等待后台处理后 `latest` 与 `versions` 均指向新版本，未重复上传同版本。附注标签均指向实际构建提交 `face630`。

## 边界

- `chatgpt` 未在 `.246` 完成运行验证，因为没有安装 ChatGPT / Codex 桌面；本轮只验证了包更新与失败原因归类。
- 任务能力的真实闭环（跨 Agent 派发）在本批只做了插件加载与健康检查级别的验收，未逐插件跑完整任务链路。
