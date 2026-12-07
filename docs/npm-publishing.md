# npm 发布说明

## npm 地址

- 官网：https://www.npmjs.com/
- 注册：https://www.npmjs.com/signup
- 包仓库：https://registry.npmjs.org/
- 账号登录：`npm login --registry=https://registry.npmjs.org`
- 查看当前账号：`npm whoami --registry=https://registry.npmjs.org`

发布账号为 `brightlee7788`。本机当前没有 npm 登录状态。仓库根目录的 `.env` 已被 Git 忽略，
只用于本机发布；不要把 `.env`、密码或令牌提交到 Git，也不要将令牌发送到聊天中。

如 npm 账号暂时锁定，先使用核心包内置的十三个默认插件，或在 abweb 中通过 Windows
本地插件目录安装其他插件。`mab pair` 显示的是 abweb 浏览器配置码，不能用于 npm 发布。

在 npm 网站进入 **Access Tokens** 创建可发布新包的令牌，并按 npm 当前要求完成双因素认证或使用支持发布的令牌。将令牌填入仓库根目录的 `.env`：

```dotenv
NPM_PUBLISH_ACCOUNT=brightlee7788
NPM_TOKEN=在这里填写令牌
```

`NPM_PUBLISH_ACCOUNT` 仅用于校验 `npm whoami`，不是登录密码；无需把 npm 网页地址写入 `.env`。

## 包划分

本轮仅改名，尚未发布；下列新包名安装命令需在 registry 切换后使用。正式发布时先发布并验收 `agent-bridge-auncore`，再发布总包。

总包为 `agent-bridge-aun`；AUN 独立插件为 `agent-bridge-auncore`，其 `agentBridge.id` 和插件清单 ID 均保持 `aun`。`--only=agent-bridge-aun` 只选择总包，`--only=agent-bridge-auncore` 只选择独立插件。旧插件包名与新总包同名，不应再作为插件安装目标。

| 包 | 作用 |
|---|---|
| `agent-bridge-aun` | 总包（常驻后台），默认内置 abweb、AUN、千问办公、DSH 桌面版与 Linux Chrome 网页版、豆包、飞书、WorkBuddy、ChatGPT/Codex、两个 CLI 和个人助理 |
| `agent-bridge-qwenwork` | 千问办公独立插件包 |
| `agent-bridge-dsh` | DeepSeek Harness 独立插件包 |
| `agent-bridge-dsh-chrome` | Linux Google Chrome 中 DSH 网页版的 CDP 插件 |
| `agent-bridge-doubao` | 豆包独立插件包 |
| `agent-bridge-abweb` | 管理页面独立插件包 |
| `agent-bridge-auncore` | AUN 通道独立插件包 |
| `agent-bridge-feishu` | 飞书通道独立插件包 |
| `agent-bridge-chatgpt` | 远程 ChatGPT/Codex CDP 独立插件包 |
| `agent-bridge-workbuddy` | WorkBuddy 独立插件包 |
| `agent-bridge-zcode` | ZCode 桌面端 CDP 独立插件包 |
| `agent-bridge-codex-cli` | Codex CLI 独立插件包 |
| `agent-bridge-claude-cli` | Claude CLI 独立插件包 |
| `agent-bridge-pa` | 个人助理，运行时 ID 为 `personal-assistant` |

正式 npm 核心包包含十三个默认插件。独立插件包继续保留，适合单独发布、测试或替换核心包内对应版本。

当前使用非 scope 包名，不要求先创建 npm 组织。若公司已有 npm scope，可将包名改成
`@公司scope/agent-bridge` 和 `@公司scope/agent-bridge-qwenwork`，并把发布命令的权限改为
`--access public`。

## 用户安装

默认安装已经包含全部十三个插件：

```powershell
npm install -g agent-bridge-aun@latest
mab start

# 管理页面：http://127.0.0.1:26107/abweb/
```

如需单独替换或测试某个插件，也可以安装独立包：

```powershell
npm install -g agent-bridge-dsh
$env:AGENT_BRIDGE_PLUGIN_PACKAGES = 'agent-bridge-dsh'
mab start
```

运行中的 daemon 会扫描 `AGENT_BRIDGE_PLUGIN_PACKAGES` 和核心包依赖中的
`agentBridge.plugin` 声明。新增 npm 包后，重启 daemon 最可靠；已加载插件的代码或配置可通过
管理 API 的 `POST /api/plugins/:id/reload` 重载。

`mab start` 会并行检查核心包、随包插件和已安装的独立 npm 插件版本，结果保存在
`state/versions.json`，并由 abweb 的“版本管理”区域显示。插件出现新版本时可在页面点击“升级”；
新包校验或启动失败会恢复旧目录。`mab start` 在 Windows、Linux 和 macOS 的 npm 全局安装中检查 daemon 新版本；发现更新时备份旧包、安装新包、启动新进程并检查 `/api/health`，失败会恢复旧包并继续启动当前版本。网络检查失败不会阻止 daemon 启动。Windows `start-mab.ps1` 计划任务仍会在启动时先执行 npm 更新并进行健康检查。
daemon 每次启动检查一次，不在运行期间定时更新。插件则每五分钟重复版本检测。随包插件保留独立包元数据，默认信任的 `m2lihui` 提供者在 `auto-install` 策略下自动下载、替换及重载；可在 ABWeb 取消信任或改为仅下载、手动安装。新副本放在状态目录并优先加载，原内置目录保留供回滚；配置继续使用原状态目录。

## 发布者流程

在仓库根目录先执行：

```powershell
npm test
npm run publish:packages
```

确认核心包和十三个独立插件包的预检均通过、`.env` 已填写后执行：

```powershell
npm run publish:packages -- --publish
```

脚本先验证 token 对应的 npm 账号必须是 `brightlee7788`，再按顺序发布核心包和十三个独立插件包。核心包预检会检查十三个插件的清单、配置 schema 和构建入口。若 npm 要求一次性验证码，请按 npm 输出完成验证后重试未发布的包。

也可以只发布单个独立插件：

```powershell
cd packages/qwenwork
npm publish --access public
```

DSH 完成后同理进入 `packages/dsh` 发布。发布前必须确认 `package.json` 中的 `name`、`version`、
`repository` 和 `files` 正确；版本号更新后才能再次发布同名包。

AUN 通道使用独立包 `agent-bridge-auncore`，可通过 `npm run publish:packages -- --only=agent-bridge-auncore` 单独预检和发布。飞书通道使用 `agent-bridge-feishu`，将参数换为 `--only=agent-bridge-feishu` 即可单独发布。安装后可在 abweb 的 Channel 设置中配置相应插件。

新增插件无需写入 abweb 的固定清单。npm 包名继续使用 `agent-bridge-*`；在 `package.json`
加入关键词 `mu-agent-bridge-plugin`，并声明 `agentBridge.plugin` 与 `agentBridge.type`
（`agent`、`channel` 或 `management`）。`plugin.json` 同样声明对应 `type` 与能力；
Channel 应声明 `channel`、`channel.receive`、`channel.send`。abweb 从 npm 搜索关键词获取候选包，
安装时再校验实际包名、版本、插件 ID、类型和清单。npm 搜索尚未收录时可在页面输入包名安装。

个人助理继续保留 `packages/personal-assistant`、`src-ts/plugins/personal-assistant` 目录；包名为 `agent-bridge-pa`，在 `package.json` 显式声明 `agentBridge.id: "personal-assistant"`。核心的搜索、安装、版本检测、下载和回滚使用真实包名，运行配置及 AID 关联使用稳定 ID。其他插件未声明 `agentBridge.id` 时继续按原包名后缀解析；同一 ID 来自不同 npm 包时拒绝静默覆盖。

单独预检使用 `npm run publish:packages -- --only=agent-bridge-pa`；加 `--publish` 才实际发布。预检会构建并加载真实包入口，核对包元数据、清单、运行时 ID 和版本。
