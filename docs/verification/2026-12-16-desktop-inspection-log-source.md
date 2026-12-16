# 12 月 16 日桌面巡检日志收集脚本修复

日期：2026-12-16，北京时间。

## 故障原因

本轮报错发生在 `.239` 的 EvolCore 汇总任务，不是 `.246` 五个桌面插件同时失败。汇总任务 `trig_1795746826268_2aaa6eab` 每天北京时间 10:04 读取 devproj 收发日志，10:00 的发包任务独立运行。

12 月 7 日提交 `75b0c895` 在身份目录隔离时，误将这个只读日志脚本的日志来源改为 `~/agent-bridge/aun/logs`，并引入 `../dist/src-ts/plugins/aun/identity-paths.js`。触发器保存脚本副本后，相对依赖指向不存在的 `triggers/dist/`，脚本在收集日志之前退出。即使补上依赖，也仍然会因错误的日志目录不存在而失败。

12 月 8 日 10:04 最后一次成功，后续脚本更新后，12 月 9 日至 16 日连续八次启动失败。今天失败运行编号是 `run_1797386640001_97fed7`。

实际只读确认的目录：

| 路径 | 状态 |
| --- | --- |
| `/home/lihui/agent-bridge/aun/logs` | 不存在 |
| `/home/lihui/.agent-bridge/aun/logs` | 不存在 |
| `/home/lihui/.evolcore/logs` | 存在，包含 `aun.log` 及轮转文件 |

这不是需要重新创建旧目录的情况。devproj 托管在 EvolCore，巡检收集器应读取 EvolCore 日志；Bridge 插件的身份库迁移不决定这个日志位置。

## 本工程修复

源码提交：`87c387ef`。

- `scripts/desktop-inspection-collect.mjs` 移除不需要的身份库扫描及编译产物导入，只依赖 Node 内置模块，脚本复制后可以独立运行。
- 按 `EVOLCORE_HOME` 读取宿主日志，未设置时使用用户主目录下的 `.evolcore/logs`。本机解析结果是 `/home/lihui/.evolcore/logs`。
- 显式配置的 `EVOLCORE_HOME` 必须是绝对路径；相对路径返回结构化错误，避免随触发器工作目录读错日志。
- 仅只读日志，不加载证书或私钥，不建立 SDK 连接，不修改独立身份库策略，不补发巡检消息。

没有修改 EvolCore 源码。其参考仓库通过 `git pull --ff-only` 更新到 `934df558`，本轮不需要重新编译或重启 EvolCore。没有直接编辑 `.evolcore` 里的已保存脚本。

## 验证

本机专项命令：

```sh
TMPDIR=/tmp node --test scripts/desktop-inspection.test.mjs
node --check scripts/desktop-inspection-collect.mjs
git diff --check
```

15 项全部通过，包含新增的三个回归场景：复制到没有相邻 `dist` 的独立目录后读取显式绝对日志路径、读取默认宿主日志路径，以及拒绝相对日志根路径。测试数据位于临时目录，未读写身份数据。

提交后将三个巡检脚本复制到 `.246` 的独立临时目录，使用 Node `v24.22.1` 运行同一专项测试，也是 15 项通过、0 失败、0 跳过。本次 `.246` 验证覆盖 Windows 脚本独立运行和路径兼容，没有向桌面 Agent 发送新消息，不能将其称为重新完成五目标通信验收。

使用修复后的收集器只读重放今天真实宿主日志，收集成功：

| 目标 | 今天日志结果 |
| --- | --- |
| dshfor246 | 通过 |
| qw246 | 证据不足：收到消息，但无法关联本轮验收码 |
| hms246 | 通过 |
| workbuddy246 | 通过 |
| doubao246 | 通过 |

发包运行编号：`run_1797386400001_439eb3`。汇总为通过 4 项、失败 0 项、待核验 1 项；不能把千问的证据不足报告为通过或目标失败。

修复脚本 SHA256：`c254723ac81047d3b9d8bc804f57c613e06c5c1cc2c5a2b39dabf75a2b4f4128`。

## 定时任务生效边界

已尝试通过 EvolCore 官方接口更新脚本，而非直接写入下载目录：

```sh
ec trigger update --agent abcode.agentid.cn trig_1795746826268_2aaa6eab \
  --script-file /home/lihui/dev-lih/agent_bridge/scripts/desktop-inspection-collect.mjs \
  --if-revision sha256:26ccaa9d21ad313c5859d6b825e0182a64ee575b99fe47a50b885eee47590c23 \
  --json
```

当前调用被 EvolCore 拒绝，原始错误：`persistent fullaccess Trigger requires an explicit user or management-channel action`。已有任务是 `fullaccess`，脚本更新也必须从 Owner 管理入口发起；本轮没有绕过限制、降权改配或修改凭据。

因此，源码和验证已完成，但线上定时任务仍使用旧脚本。Owner 可从 `.239` 的管理终端执行上面的明确命令；更新后应只读核对保存副本哈希和任务状态，不需要重启服务、重新创建触发器或重新审批其它桌面能力。

旧脚本 SHA256：`87ada07df634c8408b7e1885dea4e11086048824b694a33d66fd29d08fd27f69`。

EvolCore 内部要求触发器保存路径是任务目录内的相对文件名，`--script-file` 则接收本工程脚本的绝对路径并由官方接口更新副本。修复后的脚本没有相对模块依赖，日志路径也为绝对路径，无需修改外部工程来改变这个协议。

本轮没有发布 npm、重启后台、停止现有会话或补跑桌面巡检。定时任务正式恢复仍待 Owner 管理入口完成更新。
