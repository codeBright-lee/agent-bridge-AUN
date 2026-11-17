# devproj 绑定与原生技能登记核对

核对日期：2026-11-17，北京时间。EvolCore 已按要求 `git pull --ff-only` 更新至 `c6d1ec31`，仅只读参考其代码；未修改 EvolCore、ACP-APP 的源码或文档。后续技能、Agent 开关与索引均由真实授权的原生任务管理；未手工写受管配置或伪造身份。

## 实际执行过程

| 时间 | 结果 | 证据 |
| --- | --- | --- |
| 15:40:23 | devproj 发出新版认证绑定请求 | devproj 与 bridge246 的 `messages.jsonl` |
| 15:40:25 | 收到 `bridge.binding.result`，`status=bound`，附完整三文件 | 同一会话入站记录；`daemon.log` 第 1214 行附近 |
| 15:40:25 | Bridge 回包启动另一条托管任务，调用者是 Bridge，角色 visitor、模式 readonly | `daemon.log` 第 1217 行附近的 `authorization.resolved` |
| 15:40:37–40 | `/ablist --json` 返回真实目录，七个桌面可调用 | 同一会话第 15:40:40 入站记录 |
| 15:40:51 | 执行 `ec skill list` 失败；尚未进入创建、安装、启用 | `daemon.log` 第 1469–1470 行附近，`NOT_ALLOWED` |
| 15:41:03 | Agent 如实报告“Bridge 已授权，本地登记未完成”，未发送 ready | `aun.log` 第 971 行附近 |
| 15:53:11 | devproj 的只读技能路径 Menu 请求被主机拒绝 | `aun.log` 第 1716–1719 行附近；`DAEMON_OWNER_REQUIRED` |

新版邀请 `f257a615-b96c-4454-8b38-f96e53e8037d` 的真实绑定编号为 `c5c99b30-d823-41d5-825c-71c35b56933b`。再次通过指定密钥 SSH 只读回读 `.246` 的账本，确认 `bridge246.agentid.cn` ↔ `devproj.agentid.cn` 仍为 `bound`、`preauthorized=true`、`callerSetupStatus=not_reported`。没有再次绑定或解绑；桌面插件的绑定和 AID 关联未变动。

真实目录的可调用 ID 为 `doubao`、`dsh`、`dsh-chrome`、`hermes`、`qwenwork`、`zcode`、`workbuddy`；`chatgpt` 为 failed、callable=false。此结果是查询时的快照，不保证以后始终在线。

## `ec skill` 为何失败

失败命令实际是 `ec skill list`，并不是模板创建失败。当时的错误文本为：

```text
❌ [NOT_ALLOWED] Command skill is not available in a managed Agent task
```

本机存在两个安装入口：`/home/lihui/.local/bin/ec` 解析到开发工程的 `bin/ec.js`，版本 0.0.48；`/usr/bin/ec` 解析到 `/usr/lib/node_modules/evolcore/bin/ec.js`，版本 0.0.20。后者的静态托管命令白名单确实不含 skill，报错文本与本次一致；最新源码和当前开发构建则包含 skill。原失败日志未记录最终执行文件的绝对路径，故这里只记录版本冲突线索，不把它作为已证明的唯一原因，也未修改 PATH 或全局安装。

另一个独立限制是执行上下文：Owner 发送临时技能的任务与后续 Bridge 回包任务不是相同授权主体。后者实际是 visitor/readonly，不能继承 Owner 权限。即使解决 CLI 版本问题，也不能据此假定这个任务可以修改本机技能。

## 原生模板、保存与索引

只读核对的既有实现：

| EvolCore 文件 | 确认内容 |
| --- | --- |
| `kits/skills/ec-skill/SKILL.md`、`scripts/template/SKILL.md.tmpl` | 有原生创建模板，正文组织为目标、步骤、输出契约、边界情况、参考资料 |
| `kits/skills/ec-skill/scripts/skill.mjs` 的 `cmdCreate`、`cmdInstall` | 三文件所在目录安装至 `$EVOLCORE_HOME/skills/<技能名>/`，默认禁用；创建/安装按本机级鉴权 |
| 同文件的 `cmdEnableDisable` | `--level agent` 写当前 Agent 开关；安装/创建的 `--enable` 写的是本机级开关，不用于“仅当前管家启用” |
| `src/core/skill/switch-resolver.ts` | Agent 级优先于本机和内置；缺省禁用；Agent 级不承载技能正文 |
| `src/cli/skill-command.ts`、`src/core/skill/index-generator.ts` | 刷新经 daemon 重建当前 Agent 索引；索引包含名称、描述和绝对路径，正文按需读取 |

长期技能应保存双端 AID、bindingId、invitationId、绑定时间、允许的桌面范围、消息模板，以及真实目录的采集时间和桌面到声明能力的映射。description 填入已观察到的桌面名称与任务类型。邀请 token 不进入长期技能，不把 `observedAt=null` 的目录模板当作真实目录。

## 远程 Menu 的实际边界

按用户要求，仅尝试现有 `ec menu-client request`，发送身份明确为 devproj，目标为本机 Control AID `ec43850.agentid.cn`。测试请求是只读的 `skill where --json`，不是创建或安装，也未携带管理员 token：

```json
{
  "type": "menu.action",
  "id": "skill-where-20261117-1548",
  "name": "cli",
  "action": "exec",
  "args": { "argv": ["skill", "where", "--json"] }
}
```

主机实际返回 `menu.response.error.code=NOT_ALLOWED`，`error.data.reasonCode=DAEMON_OWNER_REQUIRED`，要求合法的 Control AID 协议 Owner。发送及回包日志均存在；独立 Menu 客户端未取得该响应，最终显示 TIMEOUT，不能把客户端超时当成主机没收到请求。未进一步尝试写操作或伪造成功。

源码也有与文档中“任意 CLI”说明不一致的限制：`src/core/command/cli-intent-parser.ts` 未识别 `skill`；`menu-handler.ts` 对 raw CLI 一律拒绝，并在 `execMenuForSystemControl` 明确拒绝 `name=cli`。隔离调用 `parseCliIntent` 验证 `skill where/create/install/enable/refresh` 五种 argv 均为 `kind=raw`、`Unknown command: skill`。因此当前不能把 `skill create/install/enable` 拼入 Menu 作为已经支持的远程方案。

现有 `/skill` 斜杠处理器仅提供只读与 refresh；不能杜撰 `menu.action name=skill action=create`，不能通过文件 Menu 写受管技能目录，也不以 Shell、Node 脚本或环境变量作为拒绝后的替代入口。未修改 EvolCore 来补充远程接口，也未扩大 devproj 的主机权限。

## 已生成材料与验证范围

已根据原生模板结构整理长期技能，连接资料取自真实 bound 回包，目录取自 15:40:40 的真实响应。文件保存在本工程外：

```text
/home/lihui/.codex/artifacts/bridge-binding/f257a615-b96c-4454-8b38-f96e53e8037d/persistent/bridge-desktop-78e464c11998bc9a1669cfb9b735b4f6/
  SKILL.md
  references/connection.json
  references/catalog.json
```

使用既有 `ec-skill` 实现，在临时隔离 home 中验证：创建原生骨架、三文件 frontmatter 合规、默认禁用安装、仅目标 Agent 开关启用、生成可发现的索引、兄弟 Agent 保持禁用，以及双端 AID/绑定编号/真实目录一致。全部通过，临时目录已清理；这不是在真实 devproj 中完成安装的证明。

上述结果是 15:53 时的阶段状态；16:21 后已通过现有管理入口继续完成真实登记，无需用户重复执行绑定。

## 后续真实登记与新会话发现

普通 Owner 任务执行正式安装命令仍被拒，实际原因是本机级技能要求 daemonowner。只读核对发现旧 daemon 配置使用 `owner`，而技能脚本读取 `owners[]`；未修改该配置或换脚本入口绕过。

使用现有 ECWeb 本机管理 Menu（`ws://127.0.0.1:42705/`）的 `menu.action name=trigger action=create`，创建一次 `permissionMode=fullaccess`、`scheduleType=once` 的 `trigger_session`。服务器提供真实管理鉴权，daemon 记录 `authorizedBy=lihui7.agentid.cn`、`processRole=fullaccess-run`、`dataScope=daemon`。这与不受支持的 `menu cli/exec skill` 不同。

- 单次 Trigger：`trig_1794903658265_e0e48b62`；run：`run_1794903658301_a3f61a`。
- 任务：`task-73c3e05cf9`；EC 会话：`meta_20261117_1794903658317`。
- Agent 实际执行 `/home/lihui/.local/bin/ec skill install <三文件源目录>`、`enable <技能名> --level agent`、`refresh devproj.agentid.cn --json`，并用原生查询回读。
- 单次任务完成后已通过原生 `ec trigger delete` 删除，未修改 Agent 全局权限。

真实路径：

```text
/home/lihui/.evolcore/skills/bridge-desktop-78e464c11998bc9a1669cfb9b735b4f6/SKILL.md
/home/lihui/.evolcore/skills/bridge-desktop-78e464c11998bc9a1669cfb9b735b4f6/references/connection.json
/home/lihui/.evolcore/skills/bridge-desktop-78e464c11998bc9a1669cfb9b735b4f6/references/catalog.json
/home/lihui/.evolcore/agents/devproj.agentid.cn/skills/.index-local.md
```

独立回读三文件与源完全一致。SHA256 分别为：`a4c8e864a7b38549601ce22414ef20dd52f2a7e08cae0b1611e72afe9559b3f0`、`8174887feb6ad7ff263ba3030d249c6e3fa89fe49fec2b6e067f25c00374e93c`、`96ffd1d751de046a500a0a13315a56c3fec642956b4aedc2e7b2a2b3ae16ac65`。本机级开关无该技能项，devproj Agent 开关为 enabled=true；索引含技能名、真实桌面名称与绝对路径。

16:25 的新 Owner 话题 `thread-1794903457586-8177-76a0` 未提供 Bridge AID、bindingId、技能名或路径。任务 `task-c462e12346` 自行加载长期技能、读取连接资料，查询真实 `/abhelp`、`/ablist --json`，确认 WorkBuddy ready、callable=true。新会话发现与目录查询已实际通过。

## 桌面终态验收中的异常

16:25:54，devproj 仅发送一次校验任务，消息 `m-6e4123d307074120b19f9970525bb723`，标记 `WB-BRIDGE-20261117-b61f9a`。Bridge 日志只有 manager 开始，无完成或回包；桌面没有标记、生成或待确认状态，但独立话题的原生历史查询返回“WorkBuddy 当前忙或正在等待交互”。未将消息 ACK 当成桌面成功，未发送 ready。

只读确认 `.246` 只有本次入站请求未见终态后，使用原生 `mab restart` 恢复后台。全部插件回到原基线；绑定和已安装技能保留。该旧请求随旧后台退出而终止，没有重发旧标记。恢复后的新 Owner 话题 `thread-1794905119784-8539-18c3` 再次从索引自行发现技能，16:47:25 发出唯一新任务 `m-adbf59294d0d48fe8874bc2114153a85`、标记 `WB-BRIDGE-20261117-c82a1d`，仍未进入桌面，表明不能仅解释成偶发旧队列。

本轮四个自动复查 Trigger 已删除；未删除原有历史复查任务。仍保留当前绑定，不以解绑重绑掩盖桌面调用异常。

17:08:38，devproj 在独立 Bridge 话题 `thread-1794904613321-5916-b887` 发送新标记 `d04ee8` 的唯一任务（`m-d0cad887820e4ea6831e47fd41754448`），17:08:53 收到来自 Bridge 的真实入站文本 `WB-BRIDGE-20261117-d04ee8=44488301`（`m-8dcfda884a1440d4b4f4be1ede2ea22a`）。这是已收到的后续结果记录，不据此扩展为所有桌面能力验收通过。用户随后要求先收尾第 1 步，不再继续 WorkBuddy 排查或业务测试。

## 第 1 步最终验收与部署

源码提交 `7925dec` 已推送 main，仅修改 AUN 插件、对应回归及说明文档；新增网页“复制绑定说明文本”，保留下载兼容。说明包括原 Owner 任务继续处理回包、官方技能登记与私有文件加长期导航两条路径，不声称当前 `cli/exec` 支持 skill。

本地验证：97 项专项全部通过；完整 `npm test` 共 2097 项，2089 通过、8 项 Windows 专用测试在 Linux 跳过、0 失败；`npm run build:packages`、页面脚本语法检查、`git diff --check` 通过。包内 43 个文件均在预期清单范围；隔离安装后可加载 AUN 并检查文本入口与登记说明。

对应提交的 AUN 验证包已部署 `.246`，未发布 npm，沿用测试主机当前清单版本 1.0.73，按提交及文件摘要区分，不能视为新的正式发布。验证包 SHA256：`491a0f2091c65100b0dba0649a398a046237cc9ed4624c07afb0a3ff05e595f3`。部署前文件备份在远端 `state/verification/aun-before-text-7925dec/`。

重启回到原计划任务后，daemon PID 3008，`/api/health` 为 ok、15 个插件状态恢复原基线。以下四个线上文件 SHA256 与本地验证包完全一致：

| 文件（相对插件的 `dist/src-ts/plugins/aun/`） | SHA256 |
| --- | --- |
| `bridge-binding.js` | `a1bd98c7441bfca7b1e0d9f3f9653d7b6c597c3178113db7b1e2ba8336a4fd57` |
| `index.js` | `be0566e9b1420d178b17a3bff6cad2c6d45615238a941f47035da7b0b04893df` |
| `public/index.html` | `023f180b8cc0d31d78ba71b9d0ea2e6d1bfce08d19d088befaf46a3be2300744` |
| `public/app.js` | `b88abcb3e9467c0c3a804b0935cbc4bcb0e2c0adc98cb7692a3710f502c3a934` |

实际 HTTP 页面 `/abweb/channels/aun` 和脚本均返回 200，包含新文本复制入口。页面复制行为由专项回归验证，本轮未另启浏览器创建新邀请。临时诊断计划任务已删除，本机诊断端口 39459 已关闭。

最后只读回查确认：`bridge246.agentid.cn` ↔ `devproj.agentid.cn` 仍为 bound，manager `allowedPeers` 包含 devproj；三文件摘要未改变、Agent 开关 enabled=true、真实 `.index-local.md` 含该技能。本机级 `.switches.json` 不存在，没有本机级默认启用。`callerSetupStatus=reported_ready` 是 Agent 自报；17:02 的首次 ready 早于上述计算回包，不作为桌面通过证据。
