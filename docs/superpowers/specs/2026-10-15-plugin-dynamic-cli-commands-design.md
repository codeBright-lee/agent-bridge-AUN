# 通道插件动态 CLI 命令设计

## 目标

为 `mab` 增加稳定的通用入口，让每个通道插件自行提供命令、参数说明和执行逻辑。AUN、飞书或未来的其他通道新增命令时，只升级对应插件；已运行的 `mab` 核心进程不需要升级。

首次落地需要升级一次核心 CLI 和 daemon，加入通用协议。此后在协议版本不变的前提下，插件新增命令只需升级并重载插件，无需重启或升级核心进程；变更通用协议才需要升级核心。

本文设计已落地，首批命令用法示例：

```text
mab aun help
mab aun status
mab aun list
mab aun default-owner
mab aun default-owner set <owner-aid>
mab aun create <aid> [--owner <owner-aid>] [--agent workbuddy]
mab aun bind <aid> <agent>
mab aun unbind <agent>

mab feishu help
mab feishu status
mab feishu bind <bot-id> <agent>
```

`mab` 只负责解析通用选项、连接本机 daemon、转发请求和格式化结果；`aun`、`feishu` 等命令由对应插件决定。

## 核心边界

### 核心进程负责

- 提供 `mab <plugin-id> ...` 通用入口。
- 从 daemon 查询已启动插件的命令清单。
- 将命令参数以结构化 JSON 转发给插件。
- 支持 `--json`，便于 Codex、Claude 和脚本调用。
- 复用现有 daemon 地址、令牌、配对会话和插件生命周期。
- 插件停止、重载或升级后，命令清单随之更新。

核心不内置 AUN 或飞书的业务命令，也不直接加载 AUN SDK、飞书 SDK。

### 通道插件负责

- 声明命令名称、中文说明、参数、示例和危险操作提示。
- 校验参数并执行通道业务逻辑。
- 返回结构化结果、退出码建议和用户可读消息。
- 随插件版本增加、删除或修改自己的命令。
- 复用现有业务方法；跨插件关联通过现有控制 API 完成，不直接修改其他插件的配置文件。

## 插件命令协议

插件在 `plugin.json` 和运行时 manifest 的 `capabilities` 中声明 `cli`，激活时通过现有 `PluginContext.http.register` 注册两个固定路由：

```text
GET  /api/plugins/<plugin-id>/commands
POST /api/plugins/<plugin-id>/commands
```

当前插件路由采用精确路径匹配，GET 和 POST 使用同一路径即可，无需增加通配路由。命令在 POST 请求体中传递，由插件自行分派。后台通过插件现有路由注册得知能力；`GET /api/plugins` 中的 `cli` 能力用于发现入口。

核心不需要理解命令的具体名称。命令清单响应示例：

```json
{
  "protocolVersion": 1,
  "plugin": "aun",
  "version": "1.0.21",
  "commands": [
    {
      "name": "create",
      "summary": "创建 AID，并可选关联 Agent",
      "usage": "mab aun create <aid> [--owner <owner-aid>] [--agent <plugin-id>]",
      "examples": ["mab aun create new.agentid.cn --owner owner.agentid.cn --agent workbuddy"]
    }
  ]
}
```

执行请求示例：

```json
{
  "protocolVersion": 1,
  "argv": ["create", "new.agentid.cn", "--owner", "owner.agentid.cn", "--agent", "workbuddy"]
}
```

原始参数数组由插件解析；核心不维护参数类型系统，插件新增选项、布尔开关或子命令也不需要核心升级。不将参数拼成 shell 命令，也不执行命令清单中的可执行文件或代码。

执行响应统一包含：

```json
{
  "ok": true,
  "message": "AID 已创建并关联到 workbuddy",
  "data": { "aid": "new.agentid.cn", "agent": "workbuddy" }
}
```

插件成功时返回 2xx 和 `ok: true`；参数或业务失败返回 4xx 和 `ok: false`；插件内部或外部服务失败返回 5xx 和 `ok: false`。三种情况均保留 `message`，失败时可在 `data` 中携带已经完成的步骤。核心只透传错误消息，不复制插件业务判断。

## CLI 行为

### 通用命令

```text
mab <plugin-id> help [command]
mab <plugin-id> <command> [args...] [--json]
```

执行流程：

1. 读取 daemon 地址并连接本机控制 API。
2. 请求插件命令清单；`help` 展示清单或指定命令的用法。
3. 仅提取核心保留的 `--json`，其余参数按原始顺序放入 `argv`；遇到 `--` 后不再提取核心选项。
4. 调用插件命令路由并等待 JSON 响应。
5. 普通模式打印 `message`；`--json` 的 stdout 只打印一个响应 JSON，诊断日志写入 stderr。传输失败由 CLI 生成同形状错误 JSON。
6. 成功退出 `0`，参数或业务失败退出 `2`，后台不可用、协议无效或服务内部错误退出 `1`。

插件未安装、未启动或没有命令时，CLI 输出可操作的错误；daemon 不可达时提示先执行 `mab start`，插件未启动时提示到 ABWeb 启动插件。读取帮助不会自动启动、安装或升级插件。插件重载后，下一次命令调用自动读取最新清单。

核心现有 `start`、`stop`、`restart`、`update`、`status`、`pair` 等顶层命令优先，只根据首个参数判断；插件参数中的同名词不会被核心截获。`help`、`--help` 为只读帮助，指定命令时展示清单中的用法，不执行业务。插件 ID 不能占用核心保留命令名。

### 动态发现

`mab --help` 保留核心静态帮助，daemon 可达时附加声明了 `cli` 的插件 ID、状态和显示名；后台未运行也能查看核心帮助。`mab <plugin-id> help` 永远以 daemon 当前返回的命令清单为准。核心不缓存命令定义，也不要求重新安装核心包。

## AUN 命令建议

第一版 AUN 插件提供：

```text
mab aun status
mab aun list
mab aun agents
mab aun default-owner
mab aun default-owner set <owner-aid>
mab aun create <aid> [--owner <owner-aid>] [--agent <plugin-id>]
mab aun bind <aid> <plugin-id>
mab aun unbind <plugin-id>
```

`default-owner` 不带参数返回当前配置中的 `owner_aid`；`default-owner set <owner-aid>` 校验 AID 格式并更新该配置。`create --owner` 的显式值优先；省略时回退到同一配置中的 `owner_aid`，两者都没有时返回参数错误，不创建身份。ABWeb 创建表单也读取该插件配置，因此 CLI 与 ABWeb 共用默认 Owner。Owner AID 只表示本地归属配置，不代表远端 Owner 关系已经签名或激活。

`create --agent` 先检查目标是已发现且就绪的 Agent，再调用现有 AUN 身份创建流程；连接成功后，复用 ABWeb 的 `PATCH /api/plugins/:id/aid` 完成绑定及目标 Agent 配置保存，不能只调用 AUN 的内部绑定方法。AID 创建成功但连接或绑定失败时，响应必须明确表示 AID 已保留，避免自动化工具重复注册。创建请求超时不自动重试，先查询 `list` 和本机身份状态；身份已在本地时复用已有身份。当前绑定与 Agent 配置保存是先后进行的两步，第二步失败时可能已保存通道绑定，必须返回部分完成状态并回读核对，不能宣称整个操作有事务回滚。`agents` 从 daemon 当前已启动且类型为 Agent 的插件动态生成，不写死 `workbuddy`、`qwenwork`、`dsh`。

`bind` 复用当前单个 AID 到单个 Agent 的映射语义；`unbind <plugin-id>` 清除该 Agent 的 AUN 绑定和 AID 配置，保留身份及密钥。新绑定可能替换该 Agent 的旧绑定，结果中应说明旧值和新值。

动态 Agent 列表以及跨插件配置保存需要访问控制 API：一次性在 `PluginContext.runtime` 注入 daemon 实际控制地址（包括端口回退后的地址），插件只调用该本机地址，复用已有 HTTP 接口；不猜测固定端口，不引入通道专用核心分支。

Owner AID 继续沿用现有本地归属配置语义，不代表完成远端 Owner 关系签名。删除 AID、修改密钥库、直接执行 `ec` 命令不纳入第一版 CLI。

## 飞书命令建议

飞书插件可独立提供：

```text
mab feishu status
mab feishu list
mab feishu bind <bot-id> <plugin-id>
mab feishu unbind <bot-id>
mab feishu setup begin
mab feishu setup poll <device-code>
```

飞书不复用 AUN 的 AID 格式校验和身份注册流程。绑定使用飞书已有 `bindBot` 业务方法，不调用 AUN 专用的全局 AID 接口。`unbind` 只移除该机器人与 Agent 的绑定，保留机器人配置。

`setup begin` 返回现有授权流程的 URL、设备码和轮询间隔；`setup poll` 查询一次授权结果。等待用户授权、拒绝、过期均通过结构化状态表达，不能宣称无人参与完成授权。轮询间隔由插件返回，CLI 不阻塞长时间等待，也不显示或记录 App Secret。设备码只出现在本机授权命令的必要响应中，不写运行日志；`--json` 同样不返回 App Secret、令牌或密码。

这些命令随 `agent-bridge-feishu` 独立发布。首批实现状态、列表和绑定；授权命令作为后续仅升级飞书插件的示例，不要求首批一并实现。

## 安全和兼容性

- 命令路由只允许通过已有 daemon 控制 API 访问，继续使用现有 Bearer 令牌、配对令牌和回环地址策略。
- 插件命令默认要求插件处于 `ready` 状态。
- 命令清单只包含 JSON 声明；通用层校验插件 ID、协议版本、命令名、字符串数组和响应结构。插件校验自己的参数，并限制请求体大小。通用层限制响应体大小和请求超时。
- 插件升级时可以新增命令；删除或重命名命令属于插件自身的兼容性变化，`help` 必须反映当前版本。
- `protocolVersion: 1` 固定通用输入输出语义；未知版本明确报错。新增插件命令不是协议升级，命令清单中的额外说明字段允许忽略。
- 核心只校验通用协议，不解释 `data` 内容；插件自行脱敏，不把凭据放进帮助示例或完整参数日志。
- 第一版 CLI 只访问本机回环地址，沿用现有回环访问策略；不提供远程连接选项。已有局域网 API 的鉴权保持原有行为。
- 控制地址使用实际监听 IP 和端口；`localhost` 按实际解析结果处理，`0.0.0.0` 和 `::` 分别映射为 IPv4、IPv6 回环地址。仅绑定某个具体网卡地址时，网络 API 继续可用，动态 CLI 会提示改用回环或通配监听。

## 分阶段实施

1. 一次性升级核心：增加通用转发、保留命令分派、协议校验和实际控制地址注入。插件路由注册、重载注销复用现有实现。
2. AUN 插件：实现身份查询、创建、绑定和解绑命令，复用现有 identity 接口。
3. 飞书插件：实现状态、机器人列表、绑定和解绑命令，敏感字段统一脱敏。
4. 验证：构建和相关测试通过，并运行 `git diff --check`。最关键的验证是在同一个 daemon 进程和同一个 CLI 版本下，只升级测试插件，确认新增命令出现在帮助中且可以执行；停止插件后命令不可调用。另覆盖原始参数透传、内置命令兼容、JSON 输出、超时、非法协议、动态 Agent、新建后连接或绑定失败、飞书绑定及凭据脱敏。

## 暂不处理

- 不在核心维护通道业务命令注册表。
- 不让插件安装包修改全局 CLI 文件。
- 不为每个插件增加独立可执行文件。
- 不在第一版实现远程主机发现、命令补全和交互式向导。

## 验收示例

保持核心版本和 daemon PID 不变，AUN 插件从版本 A 升级到版本 B。版本 B 新增 `inspect` 命令后，`mab aun help` 自动列出该命令，`mab aun inspect <aid> --json` 可执行。飞书插件升级不影响 `mab aun` 命令。旧插件没有声明 `cli` 时继续按原方式提供 ABWeb 功能。

Codex、Claude 的典型流程是先读 `mab aun help`，再按用户要求运行 `mab aun create new.agentid.cn --owner owner.agentid.cn --agent workbuddy --json` 并检查结构化结果。CLI 提供可发现的命令，不自行解析自然语言；选择具体 AID、Owner 和软件由调用方根据用户指令完成。
