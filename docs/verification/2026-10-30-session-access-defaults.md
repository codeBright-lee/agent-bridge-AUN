# 会话查询与个人助理默认权限验证

日期：2026-10-30。工作分支：`main`。

## 原因与修改

此前个人助理的 `allowedPeers: ["*"]` 仅允许使用助理，原生历史仍检查绑定来源、逻辑会话和插件 scope 的 `nativeGrants`，因此会返回“无权读取该原生插件历史”。

- 会话查询统一采用默认 `allowFrom: ["*"]`，覆盖归档、原生历史、今日/最近小结和个人助理会话工具；旧配置缺少该字段时也全部允许。
- 个人助理的 `allowedPeers`、`allowedAgents` 默认均为 `["*"]`。Agent 通配符贯通核心、能力清单、模型工具及协调派活，包含五个桌面 Agent、CLI 和后续安装的普通 Agent。
- 保留显式名单、空数组、配置撤权、编号归属、插件实例和 scope 检查；损坏配置拒绝加载，文件修复后可重试。`/new` 后重新列举，不必在默认模式下重新授权。
- 默认开放允许任意收到的 Peer 查询其他 Peer 的本机历史；已有明确限制不会被自动改写。

## 本地验证

| 命令 | 结果 |
| --- | --- |
| `npm run build:packages` | 通过 |
| 下列八份专项测试 | 136 项通过，0 失败、0 跳过 |
| `npm test` | 858 项：854 通过、4 跳过、0 失败 |
| `git diff --check` | 通过 |

专项命令：

```bash
node --test \
  dist/tests-ts/session-access-defaults.test.js \
  dist/tests-ts/native-session-management.test.js \
  dist/tests-ts/session-management.test.js \
  dist/tests-ts/personal-assistant.test.js \
  dist/tests-ts/personal-assistant-coordination.test.js \
  dist/tests-ts/platform-integration.test.js \
  dist/tests-ts/plugin-manager.test.js \
  dist/tests-ts/abweb-model-config.test.js
```

专项通过后补强了显式撤权断言，最终完整 `npm test` 已包含该断言。新回归在旧实现上先出现预期的授权拒绝、默认值和通配符失败，再验证修改后的行为。

全量测试中以下既有 Windows 专项因当前运行环境为 Linux 跳过：

1. Windows 后台清理已有 CDP 桌面进程，保留不同安装路径的同名程序。
2. Windows 向导识别自定义安装目录并保存 DSH 真实路径。
3. Windows 安装向导隔离旧后台并固定 AUN 请求端口。
4. Windows 卸载时先停止插件再结束 mab 后台。

## 验证边界

本轮验证使用隔离目录、测试 provider、模拟 Agent 和本机 HTTP 总结端点，未执行真实 AUN 往返或桌面历史读取。不连接远程主机，不操作 `.225`，不重启 daemon、CDP 或桌面进程。

本轮没有修改版本号、发布 npm 或部署远程，不能据此认定截图主机已生效。该修改涉及核心会话权限、个人助理配置和工具，以及 ABWeb 提示；仅更新 ABWeb 页面不足以改变运行中的权限。后续正式发布仍需遵守 `AGENTS.md` 的发布门槛并完成指定主机真实闭环。
