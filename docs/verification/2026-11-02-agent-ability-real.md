# Agent Ability Windows 真机验收记录

日期：2026-11-02
测试主机：`molian@192.168.31.246`

## 只读调查

本次通过 SSH 执行 PowerShell 只读命令，没有修改生产配置、启停 daemon、重启桌面程序、发送桌面任务、调用心跳或探测 CDP。

- `GET http://127.0.0.1:26107/api/health` 返回 `status: ok`，插件数量为 12。
- 现行 daemon 路径：`C:\Users\molian\agent-bridge-main-09367a7-20261029\runtime-076-final\node_modules\mu-agent-bridge`。
- `GET /api/plugins` 显示 AUN `1.0.41`、WorkBuddy `1.1.36`、豆包 `1.0.36`、DSH `1.0.16`、千问办公 `1.0.28`、ZCode `1.0.8` 为 `ready`。ChatGPT 已处于 `failed`；没有对其执行任何恢复操作。
- `GET /api/plugins/aun/identities` 显示 `zcode246-start-test.agentid.cn`、`pa246-peer-1793243912248.agentid.cn` 存在于 EvolCore 身份列表；虽然都没有生产 bridge 关联，但无法证明其它客户端未使用，因此没有连接或读取其密钥。生产 ZCode 关联的是另一个身份 `zcode246.agentid.cn`。
- 仅提取生产 AUN 配置的非秘密字段，确认默认 `owner_aid` 为 `lihui7.agentid.cn`。未输出私钥、令牌或种子。
- 生产依赖的 `@agentunion/fastaun` 版本为 `0.5.18`。
- 首次尝试只读 `/control/status` 返回 404，之后使用现有 `/api/health`、`/api/plugins` 和身份查询接口；此 404 不表示 daemon 离线。

## 新建隔离身份的可行性

已只读检查 SDK 源码与本工程创建 AID 的调用链：

1. `AIDStore` 构造器支持显式 `aunPath`，因此可以把新测试 Provider、Peer 的密钥、SQLite 和日志保存在独立临时目录，不必接触生产密钥库。
2. SDK 新对象注册接口 `register({ aid, type, owner })` 需要注册 Owner 签名；但本工程当前 `AunPlugin.identity.create` 明确沿用 EvolCore 兼容签发流程，实际调用 `store.register(aidString)`，将 `owner_aid` 作为本地归属配置。不能把 SDK 新接口的额外门槛误判为本工程创建接口的阻断。
3. 测试沿用本工程 `identity.create` 的既定接口，在独立临时目录创建新唯一 Provider 和 Peer，记录默认 `owner_aid=lihui7.agentid.cn`，不读取或接管该旧身份。
4. Ability 采用设计中的宿主委托策略，明确指定新 Peer 为 Ability Owner；该 Peer 必须通过真实认证加密消息回复挑战，管理会话再逐次确认。兼容身份签发不代替此证明。

准备结论：可以构造独立测试宿主，避免接管旧身份。桌面 readiness 使用最新定义，但健康状态仅从原 daemon 的只读管理接口获取；本次不激活第二个桌面插件或 CDP 客户端，所以不能将此项当成新桌面版本的 CDP 验收。

## 首次隔离闭环结果

- 时间：2026-11-02 20:14:58–20:15:02（北京时间）；原始摘要见 [首次结果](2026-11-02-agent-ability-real-initial.json)。
- 两个新唯一 AID 已通过独立 `AIDStore` 创建并连接，Owner 挑战由新 Peer 通过真实加密消息回复，宿主已确认 Owner 证明成功。
- 发布在 L3 匿名读取校验阶段停止。Provider 第一跳为 `https://storage.agentid.cn:9470/<provider-label>/ability/definitions/...`；Storage 第二跳为同一存储 origin 的 `/api/storage/download`，通过签名 query 指向 CAS 对象。当前实现错误要求的第一跳路径格式是 `/<issuer>/...`，也没有兼容第二跳。
- 因此本次没有写入 L1，也没有执行 Discover、逐次确认或 readiness 回投。该失败是公开重定向白名单与实际 AUN Storage 下载 URL 形态不一致，不能通过放宽到任意外域名解决。
- 新 AID 的连接已在脚本 finally 中关闭；远端注册身份和已写入的临时 L3 对象由 AUN 服务端保留，SDK 未提供删除已注册 AID 的接口。它们没有进入生产 daemon 配置或绑定。

## 复测前待验收项目（现已完成）

以下项目在修复构建上使用已创建的隔离 Provider、Peer 身份完成真机验证：

- 新 Provider、Peer 使用独立测试密钥库完成注册与连接。
- 测试 Peer 作为宿主明确委托的 Owner，通过真实加密 AUN 回信完成挑战证明。
- 管理会话明确发布 readiness，匿名 HTTPS 读取 L1/L3 并核对内容。
- 真实加密 `protocol/discover`，管理会话逐项批准后，收到字段关联正确的 readiness 结果。
- 测试完成关闭隔离测试连接，复核原 daemon 与原关联未被改变。


## 修复构建最终真机结果

- 测试时间：2026-11-02 20:42:32–20:42:36（北京时间），测试进程退出码为 `0`。
- 测试宿主：`molian@192.168.31.246`。使用冻结快照 `/tmp/mab-ability-final-index-4as5xesa` 的 `dist`，未使用当前工作树重新构建；上传归档 SHA-256：`d3f291ca7affcf5832e9facdb3c368d43b01d4987f012525ab6aa64c585185f8`。
- 归档内 17 个运行文件逐一与远端解包文件计算 SHA-256 并核对，全部一致。逐文件摘要及运行结果保存在 [最终验收结果](2026-11-02-agent-ability-real-final.json)。
- 复用首次验收创建的隔离身份 `ability246-mvz81rxx.agentid.cn` 和 `abilitypeer246-mvz81rxx.agentid.cn`，未创建第二组身份。Owner 通过真实加密 AUN 消息完成证明；Ability 发布后匿名读取 L1/L3 成功；`protocol/discover` 收到真实加密回投；逐次确认后 readiness 得到真实回投 `status: ready`；相同 operation 重投保持 `calls: 1`，确认幂等；随后撤销能力索引成功。
- 生产 daemon 未重启或修改，桌面进程未操作。测试前后生产 `/api/health` 均为 `status: ok`、12 个插件，生产 WorkBuddy health 为 `ready`。未调用桌面任务，也未探测 CDP；因此这次证明 AUN Ability 的发布、发现、授权、回投与撤销闭环，不代表 WorkBuddy 桌面任务或 CDP 执行链路的真机验收。
- 结束时关闭隔离 AUN 连接并确认能力索引已撤销。注册到 AUN 服务端的隔离测试 AID 不能由当前 SDK 删除，仍保留；它们不在生产 daemon 配置或绑定中。
- SDK 日志出现隔离身份缺少可选 `agent.md` 的读取警告，以及撤销后一次对象不存在警告；所有协议阶段均成功，最终结果 `ok: true`。
