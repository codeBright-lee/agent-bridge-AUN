# .246 新桌面协作真机验收

日期：2026-12-10。**本轮 WorkBuddy → AUN → 千问办公 → WorkBuddy 原会话的文字协作闭环通过。** 这是本轮新建的桌面原生会话和真实请求，未沿用 2026-12-07 的历史回执。

## 用户可见结果

- WorkBuddy 会话标题：**会议纪要转行动清单方案审阅**。
- 千问任务标题：**审阅会议纪要模板**。
- WorkBuddy 自拟《会议纪要转行动清单》初稿，经自己的 AID 调用千问 `agent/task/run` 审阅。千问提出两条具体遗漏：缺少验收人及确认期限；单一负责人缺位或未认领时缺少备份及升级路径。
- 千问现场返回回执短语“会议纪要行动清单要素审阅回执”。该短语没有预填进入口提示或子任务。两条建议都由 WorkBuddy 在原会话判断采纳，原句进入修订正文，并在模板中补齐验收人、验收确认截止日、备份负责人/升级路径。
- 两个桌面及结果会话保留，用户可直接在 `.246` 查看。

## 安装与接入

正式后台原安装载荷中的总包为 `1.0.108`，`bundle.json` 却保留 `1.0.107`，启动完整性检查失败。重新下载并核验 `1.0.108` 后恢复一致载荷，通过原有用户计划任务 `aba` 启动；收尾独立读回 `/api/health` 为 `ok`、插件数为 17。

原安装的 `agent-bridge-workbuddy@1.1.50`、`agent-bridge-qwenwork@1.0.47` 未携带本次原生协作模块。在 `main` 提交 `fbed58ba2725feb338b07abe3d0570d18f634ff4` 准备独立测试版本，使用既有构建脚本打包，核对包清单、运行时 manifest、协作模块及入口加载，再上传 `.246` 核验 SHA-256，通过既有插件更新接口安装。**未发布 npm。**

| 插件 | 本轮实际运行版本 | 测试包 SHA-256 |
| --- | --- | --- |
| WorkBuddy | `1.1.51-test.20261210.1` | `7c88425b20674261349208655b51d54482a95853b56609fe7d1722a063aeb2c9` |
| 千问办公 | `1.0.48-test.20261210.1` | `1aa46bac7c28a38a93b8205a78e5738daac39af8eb3baadb96fec415a7ff3ebe` |

总包为 `1.0.108`、管理员为 `1.0.7`、AUN 为 `1.0.90`；AUN 由原自动更新策略升级，并非本轮修改或发布的包。

两个旧桌面实例未开启 CDP；用户明确允许各重启一次后，分别经桌面正常退出并重开，没有强杀或创建隔离 profile。最终 WorkBuddy 主进程 PID 为 `16932`、CDP 端口为 `51696`；千问主进程 PID 为 `15468`、CDP 端口为 `9228`。两插件健康状态均为 `ready`，千问报告 `restarts=0`、`recovering=false`。使用原安装及原用户目录；未手工清空或删除千问草稿恢复文件，重开后读回主窗口编辑器为空，但未做旧草稿逐字一致性证明。

本轮未创建身份或修改绑定：WorkBuddy 为 `workbuddy246.agentid.cn`，千问为 `qw246.agentid.cn`，管理员为 `bridge246.agentid.cn`，双方 Owner 均为 `lihui7.agentid.cn`。预检双方 `ownerVerified=true`、`published=true`；收尾再次核对绑定仍在。沿用既有授权策略，未新增授权记录。

## 原生执行证据

| 项目 | 本轮证据 |
| --- | --- |
| 用例与标记 | `TC-02`；`246-20261210-880ef4ac` |
| WorkBuddy 原生会话 | `ae7a9de3-92a9-43a8-9557-1e0ebabcface` |
| WorkBuddy 工作目录 | `C:/Users/molian/WorkBuddy/2026-12-10-20-56-34` |
| 千问新原生任务 | `mxhkdm27aak8fo11` |
| AUN 请求 | `call-c829a759-254d-4ee3-8c0a-a12f4a4016b1` |
| Provider 操作 | `op-63ab3b49-c0fc-420b-8ae8-f25588ee530c` |
| 在线发现快照 | `snapshot-discover-3a16da14-8c14-412f-aace-7f22323dbf54` |
| 目标设备 | `6db109a8-ddf5-4e3a-a7a4-843d42414647` |
| 精确能力定义 | `a200ffc191e651eaa81ba942c151a0df857f54cf726d6ca6fcf7cf23f7c2b6b4` |

WorkBuddy 原生工具记录的顺序为 `aun_self → aun_catalog → aun_discover → aun_devices → aun_call → aun_result × 4`。业务 `call` 只有一次；首次调用和前两次查询为 `RESULT_PENDING`，随后两次查询同一原请求均返回 `business_ok=true`、`result_validated=true`、`execution_state=completed`，且结果完全相同。等待期间未重发业务。

交叉核对以下独立证据：

1. WorkBuddy 原生工具记录中的自身 AID、管理员目录、发现快照、精确设备与契约。实际子任务包含完整初稿及本轮标记。
2. AUN 出站账本只有一次本轮 `agent/task/run`；Provider 操作账本为 `succeeded`，`authenticatedCaller=workbuddy246.agentid.cn`，`executionTarget.pluginId=qwenwork`，执行插件版本与测试包一致。
3. 千问当前真实任务正文包含本轮标记及同一回执、两条建议。Provider 回包中的千问原生会话 ID 与此轮结果一致。
4. WorkBuddy 原生最终消息可解析为 JSON，两条 `reviewHandling[].adopted` 均为 `true`；建议、整合引用和修订正文中的原句逐项一致。最终会话为 `idle`，没有运行中的后台任务或子 Agent。

显示层 `workbuddy-response.json` 会丢失正文部分 JSON 引号的转义，不能直接作为机器解析依据。本轮改用原生消息 `workbuddy-native-final.json` 核验，未改写原始证据或补发业务；`final-result.json` 如实记录 `nativeFinalJsonValid=true`、`renderedJsonValid=false`。本次文字协作闭环不代表显示层读取接口的 JSON 保真已通过。

## 验证与范围

`npm run build:packages` 通过。为当前会话设置独立 `TMPDIR` 后，下列协作专项共 130 项通过、0 失败、0 跳过；首次未设置 `TMPDIR` 的执行因测试前置条件失败，不计为通过。

```sh
TMPDIR=/tmp/aba-collaboration-20261210-tmp node --test \
  dist/tests-ts/aun-collaboration-context.test.js \
  dist/tests-ts/aun-collaboration-host.test.js \
  dist/tests-ts/aun-collaboration-service.test.js \
  dist/tests-ts/aun-collaboration-integration.test.js \
  dist/tests-ts/collaboration-mcp.test.js \
  dist/tests-ts/workbuddy-collaboration-tools.test.js \
  dist/tests-ts/workbuddy-collaboration-plugin.test.js \
  dist/tests-ts/qwenwork-collaboration-tools.test.js \
  dist/tests-ts/qwenwork-collaboration-plugin.test.js
```

本轮仅验收上述方向的文字协作。`call-qwen` Skill 触发、反向调用、其他桌面组合、文件交付及管理员旧路径未在本轮重新验收。本轮不是正式发布，未运行完整 `npm test` 或完整 npm 发布门槛。

主机证据目录：`C:\Users\molian\agent-bridge-validation\collaboration-20261210\`。保留 `final-result.json`、`native-tool-evidence.json`、`provider-operation.json`、`qwen-visible-evidence.json`、`qwen-review.json`、`workbuddy-native-final.json`、`workbuddy-final.json`、必要安装与重启记录，以及两个小型测试包。`preflight-result.json` 反映重启前阻塞；最终状态以 `final-result.json` 为准。

| 证据文件 | SHA-256 |
| --- | --- |
| `native-tool-evidence.json` | `1653a608bb228bd35921cc36ba4f4fcf501369c2d4c9af072a831f8046d87ef3` |
| `qwen-review.json` | `16e6034a47a458a76bf2bacb40e11085de00c383ed71185e60adca03c2275aec` |
| `workbuddy-native-final.json` | `6be8a4d6eed0339ac2cab19c111bd6f99168281b071630a6b4ed88533237a7d9` |

收尾删除本轮四个临时计划任务、截图、UI 检查中间文件及提取的第三方源码，保留原后台任务 `aba` 和两个桌面进程。清理后临时任务为 0，后台仍健康；清理清单见 `cleanup-result.json`。
