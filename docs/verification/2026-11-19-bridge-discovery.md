# AI 管家定向发现 Bridge 验证记录

日期：2026-11-19（北京时间）

本轮验证对应源码提交 `0eb136ebe7fb4a3f306754328497f5b59667639d`。实现范围包括 Bridge 路由登记、撤销和精确解析，远端名片验签读取，Owner 名录查询与本地快照，AUN FS、消息、Ability 和话题读取等 `mab` 等价入口。`devproj.agentid.cn` 仍由 EvolCore 管理，不安装或执行 `mab`；本工程与 EvolCore 身份和参数保持独立。

## 本地结果

- `npm run build:packages` 通过。
- `npm test` 通过：2249 个测试，2230 通过、19 跳过、0 失败。
- AUN 定向发现集成专项 180/180 通过；覆盖零匹配、多匹配、别名规范化、归属变化、目录读取失败、消息不群发和请求状态账本。
- `git diff --check` 通过。
- 候选包 `agent-bridge-aun@1.0.76-test.20261118.1` 的 SHA-256 为 `ccac014c7e9db7bcab93d50014c2835868cc870a7cfb671d2806f87c779b9c73`。

## `.246` 隔离验证

使用 AGENTS.md 指定的 `restore_20261023` 密钥连接 `molian@192.168.31.246`，主机名为 `DESKTOP-HANKUMD`。候选包安装在全新目录 `C:\Users\molian\aun-bridge-discovery-246-0eb136e`，没有替换在线插件、daemon、桌面进程或配置。

候选入口和清单版本一致，`bridge-discovery` 解析器能加载；独立 AUN 插件使用现有测试身份库和新建数据目录启动，健康状态为 `ready`，命令路由已注册。用测试身份执行 `bridge resolve --host 246` 时，真实 Owner Storage 返回 `DIRECTORY_READ_FAILED/EACCES`；改用其 Owner 身份执行同一只读解析时，远端名录返回 `DIRECTORY_INVALID`，提示摘要未覆盖远端数据。两种结果都按错误码停止，没有猜测 Bridge、读取第一条联系人或群发探测。

隔离运行结束后未升级在线 `agent-bridge-aun`；在线包仍为 `1.0.76-test.20261118.1`，在线 daemon 未重启。SDK 关闭时产生的 stale transport warning 属于隔离连接关闭竞态，进程退出码为 0，不影响上述入口和健康检查结果。

## 尚未完成

外部 `devproj.agentid.cn` 的真实闭环尚未验收：需要由其 EvolCore 会话自行读取 Owner Storage `/data/directories/v2/contacts.json`，按 `exttype=desktop-bridge` 与精确主机别名唯一解析 `bridge246.agentid.cn`，再通过自己的 AUN 通道调用一次 `workbuddy246` 只读任务。不能由本机代发消息或用 `mab` 冒充该会话。Owner 名录真实摘要恢复、外部闭环和对应证据完成前不发布 npm。

机器可读结果见同名 JSON 文件。
