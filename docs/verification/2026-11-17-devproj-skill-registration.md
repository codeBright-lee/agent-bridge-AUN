# devproj 绑定与原生技能登记核对

核对日期：2026-11-17，北京时间。EvolCore 已按要求 `git pull --ff-only` 更新至 `c6d1ec31`，仅只读参考其代码；未修改 EvolCore、ACP-APP 或其受管配置、技能、开关与索引。Bridge 插件未变更、未部署或发布新包。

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

真实 `$EVOLCORE_HOME/skills/<技能名>` 尚不存在，未写入真实开关、未刷新真实索引、未发送 `/bridge ready`。在只用当前公开 Menu 且不改 EvolCore、不扩大权限的约束下，远程持久登记未能完成；后续新会话自动发现和真实桌面任务也尚未验收。不能让用户再次绑定掩盖该限制。
