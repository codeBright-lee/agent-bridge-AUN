# 新建 AID 自动完成本地 Owner 绑定

本次定位并优化 abweb 和 `mab aun create` 的创建流程，源码提交为 `cc3b4be65e1c1b227b72f0acae373b5672aee0f3`。当本机持有 Owner 与新 AID 的有效私钥时，创建会自动调用 SDK 的 `bindLocalSubaid`，再读取新鲜 Ownership 共识并同步名录。没有 Owner 私钥时仍等待合法 Owner 确认。

## 参考代码与差异

按用户要求先执行两份参考仓库的 `git pull --ff-only`，未修改其中代码或文档：

| 工程 | 更新后提交 | 结果 |
| --- | --- | --- |
| ACP-APP | `6275c96d5` | 已拉取最新 master，App 版本 `0.1.85+250` |
| EvolCore | `651f99cb` | main 已是最新 |

App 的 `host_agent_creation_observer.dart` 在匹配本地创建意图与 Core 初始绑定回执后，调用 `OwnershipV21Service.acceptAgentCreationBindingIfVerified`。该服务检查当前 Owner、目标 AID、原始操作 ID 和首次关系版本 `0 → 1`，再调用 Owner 本地 SDK 的 `verifyCreatedAgentBinding` / `acceptCreatedAgentBinding`。所以用户无需再次点击，但协议上的 Owner 同意仍然由持钥端执行。该自动确认逻辑在 App 的 `56d6aeaf5`（2026-10-23）已出现。

Bridge 原先只会自动批准本机持钥且关联 manager 的 agent Owner。普通本地 Owner（包括 human）走注册后等待流程；单独升级 SDK 不会自动补上调用链。本次复用已经安装的 `@agentunion/fastaun@0.5.31`，没有升级 SDK，也未直接读取、输出或复制私钥内容。该 SDK 的实际实现已支持 human 或 agent Owner 本地签署。

本次为普通本地 Owner 增加双边签署，保留 agent manager 原有的精确请求自动批准。签署前验证新 AID 的签名声明和目标 Owner；独立 slot 加载 Owner，并由 SDK 创建短连接。调用结束关闭临时客户端与 Store。SDK 返回 `completed` 后仍读取新鲜共识，尚未达成共识不得写入 Owner 名录。已确认身份的重试只观察现状，不重复注册和签署。

## 验证

- 创建专项 19 项通过；创建、AUN 插件与 SDK 加载专项合计 93 项通过。
- 完整 `npm test`：2,464 项，2,438 通过，26 跳过，0 失败。跳过项为 Windows 专用场景及当前托管 TMPDIR 不允许的跨文件系统场景。
- `npm run build:packages`、候选包 `npm pack --dry-run`、隔离目录实际安装及加载、`node --check tests-ts/aun-create-local-owner-246.cjs`、`git diff --check` 均通过。
- 候选包为 `agent-bridge-aun@1.0.78-test.20261124.2`，仅供隔离验证，没有发布 npm，也未替换在线后台。

`.246` 使用显式 SSH 密钥连接成功；本机 SDK 枚举到 30 个可用身份，其中没有 `lihui7.agentid.cn` 的私钥。因此真机使用已持钥的 `bridge246.agentid.cn`（agent）验证本地签署。human Owner 分支经过回归验证，但未宣称在人类 Owner 私钥缺失的机器上完成真机验收。

验收目录为 `C:/Users/molian/agent-bridge-verification/local-owner-cc3b4be`，候选包实际安装在独立 `candidate/node_modules`，运行独立插件实例与 state。未替换或重启在线后台。

| 创建入口 | 新身份 | 结果 |
| --- | --- | --- |
| CLI 命令处理入口 | `localbind-cli-f22ec1d6.agentid.cn` | HTTP 200、连接 ready、名录 synced、重试不重复签署 |
| abweb 使用的 HTTP 创建处理入口 | `localbind-http-b49e5bd0.agentid.cn` | HTTP 201、连接 ready、名录 synced、重试不重复签署 |

两者均形成 `consensus`、关系版本 1、`lock=locked`、`cached=false`；独立客户端中每个新身份恰好执行一次本地双边签署。验收直接驱动实际插件的两个处理入口，未运行浏览器点击测试或独立 CLI 进程；真机网络注册、SDK 双边签署、权威共识查询及名录写入均为真实调用。在线 AUN 配置前后字节一致。

候选 tarball SHA-256：`34d01bef9576fa132a671ed115cf267227f6167b200a63144b283621b6551187`。

本地与真机已安装的 AUN 编译入口 SHA-256 均为 `927330a0c2c011d20dd3032ea764c584d28f3ddd917e2ff9d150e0c83d70954f`。本地构建代码与源码提交一致。

## 尚存边界

缺少本地 Owner 私钥时，只改 Bridge 无法签署 Owner 本人的文件。若仍要在 abweb/CLI 发起创建后免二次点击，需要持钥 App 接收并核验与用户本次创建意图关联的请求，再执行自动批准；当前 App 的自动批准仅在它已知的创建流程中触发，普通绑定通知不等于创建授权。本次未改两个只读参考工程，也没有把本机测试的 agent Owner 替换成用户本人。

测试创建的两个身份保存在 `.246` 原 AUN 密钥库与 `bridge246` 名录中，未关联桌面 Agent。验收结束插件客户端已关闭。完整机器结果见同目录的 `2026-11-24-aun-local-owner-create.json`。
