# AUN 插件固定名称及 .246 复测

日期：2026-12-07。按用户要求固定现有名称：后台总包 `agent-bridge-aun`，AUN 插件 `agent-bridge-auncore`，内部插件 ID 继续为 `aun`；不再改回旧插件包名，也不再采用此前提出的 `agent-bridge-host` 候选。

本轮复测全部通过。原始结果汇总见[同名 JSON](2026-12-07-auncore-recheck-246.json)，需求变更见[插件按需安装与独立目录需求](../superpowers/specs/2026-12-07-agent-bridge-host-on-demand-design.md)。没有修改运行源码、发布 npm 或替换在线旧实例。

## 产物与环境

使用已提交源码 `7acc847a3d281f4152725f68b48f0934e385e944` 构建的既有固定产物；后台构建标记 `dirty:false`。本轮未重建或覆盖同版本产物，源码中的 AUN 实现与该提交一致，之后仅有插件 README 更正。

| 产物 | 版本 | 获取及核对方式 |
| --- | --- | --- |
| `agent-bridge-aun` | `1.0.106` | 使用上一轮已验证的固定 tarball，核对 SHA-256、SHA-512 和安装后的 720 个文件 |
| `agent-bridge-auncore` | `1.0.87` | 在 `.246` 从公开 npm registry 获取固定版本 tarball，核对 registry、既有发布记录和实际文件的 SHA-512，再安装并逐一比较 52 个文件 |

主机为 `molian@192.168.31.246`（`DESKTOP-HANKUMD`）。显式使用工程记录的 SSH 密钥，首先运行 `hostname` 确认连接。验收目录为 `C:\Users\molian\agent-bridge-validation\20261207-auncore-recheck`；只读确认在线旧安装后，在独立状态、端口及插件目录中运行候选后台。

## 验证结果

- 本地运行 `node --test dist/tests-ts/bundled-package.test.js dist/tests-ts/plugin-catalog.test.js dist/tests-ts/aun-home-isolation.test.js`：21 项通过、0 失败、0 跳过。覆盖独立包加载、包名/插件 ID 映射、总包过滤和独立身份目录。
- 在 `.246` 复用 `tests-ts/npm-package-rename-246.cjs`：独立安装两包，AUN 按 `agent-bridge-auncore` 识别；后台启动、停止及再次启动成功；旧后台名称识别、升级成功和健康失败后的回滚成功。
- 在 `.246` 复用 `tests-ts/aun-home-isolation-246.cjs`：CLI 和 HTTP 创建身份成功；真实 AUN 加密请求与回执成功；插件重载后恢复独立身份，旧关联被清除。
- 本轮三个新测试身份均位于 `C:\Users\molian\agent-bridge\aun\AIDs`；没有在 `.evolcore` 创建新身份，旧 `.evolcore/AIDs` 名称清单前后相同。没有读取或复制旧身份数据库、令牌或私钥内容。
- 安装树与固定 tarball 逐文件一致：后台 720 个文件、AUN 插件 52 个文件；插件包声明、清单、运行时 ID 与版本一致。
- 隔离后台只配置 `abweb`、`aun` 两个插件。没有独立安装或加载 `agent-bridge-pa`。在线后台健康，PID 保持 `24180`，没有替换或重启在线实例。

核心复测时间为北京时间 19:26:20–19:31:34，最终安装文件核对完成于 19:32:38；具体 UTC 时间保存在 JSON。

## PA 与本轮边界

按用户后续指示，PA 暂不下载、不安装、不启用，npm 上已有包继续保留，不执行下架、废弃或重新发布。当前固定后台包仍含旧的 PA 内置副本，本轮通过独立插件目录使其不加载；这不代表插件拆包已经完成。需求文档已将 PA 排除在本阶段安装选择和自动补装之外。

本轮只验证既有产物的名称、加载、生命周期和 AUN 真实通信；加密回执由本轮测试身份的隔离入口返回，没有验证 WorkBuddy 等桌面客户端的真实会话。没有重新执行完整 `npm test`、重建 MSI、实施插件按需拆包或统一全局目录。

北京时间 19:28 查询时，总包公开 registry 的 `latest` 仍为 `1.0.105`，`1.0.106` 尚不存在；AUN 插件 `latest` 为 `1.0.87`。本轮没有重传历史发布请求、创建新正式发布标签或升级其它主机。
