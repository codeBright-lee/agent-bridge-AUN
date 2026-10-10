# Channel 插件自主管理页面设计

## 背景与目标

当前管理页面是 ABWeb（`/abweb/`）。它直接绘制 AID 列表、创建表单和 Agent 关联控件；控制服务的 `/api/aids`、`/api/plugins/:id/aid` 也直接查找 AUN 插件。最新 `main` 已增加飞书 Channel，其机器人授权使用 `setup/begin`、`setup/poll`，配置项是 `app_id`、`app_secret` 等，不能沿用 AID 表单。

目标是安装并启动新的 Channel 后，ABWeb 无需修改或重新发布即可出现相应设置入口。身份、授权、配置、连接状态和绑定操作由各 Channel 插件负责；ABWeb 只管理通用插件生命周期和页面导航。

## 方案选择

| 方案 | 优点 | 问题 |
|---|---|---|
| ABWeb 为 AUN、飞书分别编写页面 | 初期改动少 | 每增加一个 Channel 都要发布 ABWeb |
| 用一套 JSON 表单描述全部操作 | 普通配置项容易复用 | 飞书设备授权、轮询及 AUN 身份列表会演变成复杂的页面描述协议 |
| Channel 自带管理页，ABWeb 动态加载 | 平台契约小，插件能独立发布和更新 | 每个 Channel 维护自己的少量页面代码 |

采用第三种。普通字段仍可复用现有 `config.schema.json` 做服务端校验；不把多步交互硬塞进通用表单协议。

## 插件契约

`plugin.json` 可选增加 `managementPage`，值为插件实际注册的同源页面路径。例如：

```json
{
  "id": "feishu",
  "type": "channel",
  "managementPage": "/abweb/channels/feishu"
}
```

- 仅 `type: "channel"` 可声明此字段。路径必须严格等于 `/abweb/channels/<插件 id>`；不接受完整 URL、查询参数、路径穿越或其它插件的路径。
- 插件启动时通过现有 `context.http.register` 注册这个 GET 路由及其同前缀静态资源。停止或重载时由现有路由注销机制移除。
- 页面由插件包提供并随 npm 包发布，不依赖核心包中的源码路径。新增 Channel 只需遵守清单和路由契约。
- 不声明 `managementPage` 的旧版 Channel 仍可发现、安装、启停；其标签显示“插件未提供设置页面”，不推断其私有 API。

## ABWeb 职责

ABWeb 从现有 `/api/plugins` 取得插件清单，筛选 `type: "channel"`，按显示名称生成 Channel 二级标签。标签不写死 `aun`、`feishu` 或未来插件名。

选中已就绪且声明页面的 Channel 时，ABWeb 在固定尺寸的同源 `iframe` 中加载其 `managementPage`，不把插件脚本插入 ABWeb 主页面。未启动、失败或没有页面时显示插件状态、失败原因及现有的启动操作；刷新插件列表后自动增加或移除标签。插件管理表仍提供安装、升级、启停和版本信息。通信记录和运行日志仍是 ABWeb 通用视图。

Channel 页面与 ABWeb 同源，通过已有配对登录态调用管理 API。页面及静态资源可匿名加载，数据和写操作仍按控制服务现有的令牌规则鉴权；不得把令牌放进 URL、日志或 HTML。`iframe` 只用于页面组织，不作为安全沙箱；已安装插件本来就是受信任的 Node.js 代码。

## Channel 的职责

### AUN

AUN 插件提供自己的 AID 页面：已连接 EvolCore AID、本工程 AID、创建所需的 Owner AID、关联的 Agent 和错误状态。列表、创建、绑定由 AUN 插件的管理接口提供；页面只调用这些接口与通用插件列表。AID 的实际创建和 EvolCore 路由配置继续由 AUN 插件处理。

现有 `/api/aids` 与 `/api/plugins/:id/aid` 在迁移期保留为兼容入口，供旧版客户端调用；ABWeb 新页面不再依赖它们。兼容入口应委托 AUN 插件，不复制身份规则。关联操作需要更新 Agent 的 AID 配置时，通过通用配置保存接口完成，并在任一步失败时报告具体阶段及保持可恢复状态。

### 飞书

飞书插件提供自己的机器人页面：设备授权开始、授权链接、轮询结果、`app_id` 状态、凭据配置、Agent 关联和连接健康。页面调用插件现有的 `setup/begin`、`setup/poll` 及机器人配置接口；敏感的 `app_secret` 不回显。授权完成后由插件保存凭据并触发或提示重载，页面显示实际连接状态。

飞书的 `app_id` 是机器人标识，不是 AID。现有飞书清单声明了 `channel.identity.create`，但当前 `identity.create` 仅返回配置提示；迁移时应改用准确的能力名，例如 `channel.bot.setup`，且不能因能力字符串就显示 AID 创建表单。

### 后续 Channel

后续插件自行提供页面、接口和配置 schema。ABWeb 只通过清单发现其名称、状态和页面路径，不需要知道该平台的帐号字段、授权协议或绑定步骤。

## 接口与错误边界

- Channel 管理接口放在 `/api/plugins/<id>/...`，由现有插件路由注册机制分发；请求经过控制服务的现有鉴权。
- 页面静态路由放在 `/abweb/channels/<id>` 下，避免与其它插件及 ABWeb 内置文件冲突。
- 插件接口返回可读错误和适当状态码，并通过 `context.logger` 写入运行日志。ABWeb 只显示接口返回的错误，不解释平台专有错误码。
- 配置写入使用已有插件状态目录及 schema 校验；密钥只保存在服务端配置中，GET 响应继续遮盖敏感字段。
- 页面加载失败或插件中途停止时，ABWeb 显示明确状态及重试入口，不能留下空白区域。

## 兼容迁移与验收

1. 扩展清单校验、插件记录和 ABWeb 动态标签；验证任意新 Channel 清单在不改 ABWeb 代码时可出现，停止后页面不可访问。
2. 将现有 AID 页面迁入 AUN 包，保留当前已连接过滤、来源分组、Owner AID 和关联行为；旧 API 暂时可用。
3. 将飞书授权及配置页面放入飞书包，覆盖授权等待、成功、拒绝、过期和网络错误；核对凭据不回显。
4. 构建核心与独立 npm 包，检查页面文件进入包；执行插件管理和控制 API 回归测试。真实 AUN 与飞书服务的端到端连接另做环境测试。

不引入通用页面 DSL、跨插件前端框架或独立前端进程。需要新交互时先由对应 Channel 插件实现。
