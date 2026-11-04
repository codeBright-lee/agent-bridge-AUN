# AUN 名录查询与旧身份归属修复

用户已确认采用“只读 list/show + 显式 CLI 修复旧 AID 关系”。在 main 实施，Evolcore 与 Kite 仅作只读参考。

## 命令

```bash
mab directory list --self agentrouter.agentid.cn --page 1 --limit 20 --format json
mab directory show test001.agentid.cn --self agentrouter.agentid.cn --format json
mab aun directory show test001.agentid.cn --self agentrouter.agentid.cn --json
mab aun repair-owner old.agentid.cn --owner owner.agentid.cn --json
mab aun repair-old-aids --json
```

`show` 与 `info` 等价，支持 AID 或完整联系人名称查询。列表默认 20 条，最多 100 条。`--format json` 与 `--json` 等价，输出沿用 Bridge 的 `{ok,message,data}`，错误码在 `data.code`，失败退出码非零。

`--self` 选择 Bridge 当前已连接的真实身份，不是任意 Owner；只有一个连接时允许省略，多连接必须指定。没有 AUN 插件时提示安装，不借用 ec CLI。目录功能及参数解析属于 AUN 插件，核心只提供快捷分发。

## 名录读取

- 通过 SDK `resolve` 强制读取经过签名验证、与最新归属快照一致的 agent.md，不使用 config.owner_aid 推测现有归属。
- 已达成 `consensus` 的子 Agent 读取其 Owner 的 `/data/directories/v2/contacts.json`。human 或无归属的身份只能查询自己的名录；单边 pending、验证失败或远端不可用明确报错。
- 使用 `--self` 的现有 SDK Storage 连接，保持远端 ACL；不悄悄切换本机其他 Owner 身份，不读取 Evolcore 私有缓存。
- 复用 FS 权威对象读取（storage.get_object，consistency: authoritative），最大 128 KiB；校验格式、Owner、内容摘要、条目与数量。服务端可能对 64–128 KiB 对象施加更小的内联读取上限，此时返回具体 SDK 错误，不回退缓存或生成空名录。读取失败不得生成或覆盖名录。
- 查询包含顶层 Owner、个人助理及普通联系人；屏蔽项不作为可用联系人返回。根身份与联系人重复时，以联系人条目的名称、备注和显式权限为准。条目的 `owner_aid` 是记录值，不代表已核验的双边归属或可通信性。

## 显式修复旧 AID

修复对象必须为当前已连接身份，`--owner` 必填。操作不重新注册、不换密钥、不改变桌面 Agent 关联、不重启 daemon 或桌面程序。

1. SDK 新鲜验签查询；仅允许 agent 类型，既有归属或单边声明必须与显式 Owner 一致。不同 Owner、释放后重新绑定、无效或无法核验的材料拒绝，避免误转移。
2. 已有同 Owner 共识时不重做绑定，只补齐名录。
3. 本地具备 Owner 私钥时，调用 SDK `bindLocalSubaid` 正式流程；没有 Owner 私钥则调用 `bindOwneraid` 提交请求，由合法 Owner 确认。
4. SDK 任务的 `completed` 不等于双边成功。操作后强制重新核验；仅同 Owner `consensus` 返回 `repaired`，其余返回 `pending` 或具体失败。不得自动接受远端 Owner 请求。
5. 共识成功后复用 `addOwnerContact`；名录同步与归属结果分开返回。无 Owner 写权限时明确 `not_synced`，不掩盖已经完成的归属，也不重试注册。
6. 保留已有名录中用户关闭的 PA 权限与屏蔽项。默认新联系人 `allow_pa_use:true`，不覆盖显式限制。

批量命令只扫描当前已连接且明确关联桌面 Agent 的 AID。每个 AID 都重新读取签名并只使用其中核验过的 Owner 声明；没有签名 Owner、身份类型不支持或归属已释放的条目会跳过，不能用 `config.owner_aid` 补猜。共识已建立时只同步名录；需要 Owner 确认时使用 SDK 正式请求，并把操作号交给操作者通知 Owner。各 AID 串行处理，单项失败会记录具体错误并继续。

旧核心没有 `managementActor` 注入能力时，AUN 只对真实 socket 来源为 loopback 的 `directory` 和修复 CLI 命令提供兼容授权；不信任转发头，也不回退授权 `fs`。核心提供管理身份函数后，始终以其返回结果为准。

## 验证与边界

回归覆盖核心路由、JSON 输出、多连接选择、SDK ACL、损坏/超大名录、分页、不同 Owner 拒绝、单边 pending、本地双边修复及幂等同步；批量流程覆盖 loopback 授权边界、Owner 派生、pending、跳过和单项失败隔离。专项测试、完整 `npm test` 和 `git diff --check` 通过后提交 main。

在 `.246` 使用真实已连接身份验证只读名录和原有桌面聊天。需要 Owner 确认时保留 pending 并记录证据，不冒充共识成功。本任务不发布 npm、不操作 `.225`，不为验收随意改动用户现有身份归属。
## SDK 热加载

Node 的 ESM 缓存不会随插件的 CommonJS 缓存清理而失效。AUN 加载 SDK 时使用包路径及 SDK 版本作为命名空间，通过 Node 内置解析钩子将同包内 JS 依赖都带上该版本；不复制 SDK、不改 SDK 源码、不重启 daemon。相同路径相同版本复用同一依赖图，版本变化加载新图。只为 SDK 的内部依赖增加版本，外部依赖保持原有解析。
