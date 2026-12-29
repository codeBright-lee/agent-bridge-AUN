# npm 发布说明

## npm 地址

- 官网：https://www.npmjs.com/
- 注册：https://www.npmjs.com/signup
- 包仓库：https://registry.npmjs.org/
- 账号登录：`npm login --registry=https://registry.npmjs.org`
- 查看当前账号：`npm whoami --registry=https://registry.npmjs.org`

发布账号为 `brightlee7788`。本机当前没有 npm 登录状态。仓库根目录的 `.env` 已被 Git 忽略，
只用于本机发布；不要把 `.env`、密码或令牌提交到 Git，也不要将令牌发送到聊天中。

如 npm 账号暂时锁定，已安装的后台与插件仍可继续运行；需要新安装时，AUN、ABWeb、manager
分别从 npm 获取，或在 abweb 中通过 Windows 本地插件目录安装其它插件。`aba pair` 显示的是 abweb 浏览器配置码，不能用于 npm 发布。

在 npm 网站进入 **Access Tokens** 创建可发布新包的令牌，并按 npm 当前要求完成双因素认证或使用支持发布的令牌。将令牌填入仓库根目录的 `.env`：

```dotenv
NPM_PUBLISH_ACCOUNT=brightlee7788
NPM_TOKEN=在这里填写令牌
```

`NPM_PUBLISH_ACCOUNT` 仅用于校验 `npm whoami`，不是登录密码；无需把 npm 网页地址写入 `.env`。

## 包划分

正式发布时先发布并验收 `agent-bridge-auncore`，再发布总包 `agent-bridge-aun`。

总包为 `agent-bridge-aun`；AUN 独立插件为 `agent-bridge-auncore`，其 `agentBridge.id` 和插件清单 ID 均保持 `aun`。`--only=agent-bridge-aun` 只选择总包，`--only=agent-bridge-auncore` 只选择独立插件。旧插件包名与新总包同名，不应再作为插件安装目标。

| 包 | 作用 |
|---|---|
| `agent-bridge-aun` | 常驻后台、CLI 与安装维护工具，不携带插件副本 |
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

正式 npm 后台包不包含插件代码。AUN、ABWeb 与桌面 Agent 管理员是独立 npm 包，由安装脚本安装；其它桌面和可选插件也按独立包发布并按需安装。

当前使用非 scope 包名，不要求先创建 npm 组织。若公司已有 npm scope，可将包名改成
`@公司scope/agent-bridge` 和 `@公司scope/agent-bridge-qwenwork`，并把发布命令的权限改为
`--access public`。

## 用户安装

用户使用 npm 正式发布包的逐步安装、环境检查、插件选择和验收命令见[手动安装与源码构建指南](手动安装与源码构建.md#方式一从-npm-安装已发布版本)。这里保留发布者的包清单、预检与发布流程。

## 发布者流程

Windows 桌面包 `agent-bridge-desktop-win32-x64` 统一发布到 `latest`，桌面更新和在线 MSI 均从此入口获取。用 `scripts/build-desktop.mjs`、`scripts/build-desktop-portable.mjs` 和 `scripts/build-desktop-npm.mjs` 构建同一版本，正式归档同时包含完整 .NET 10 兼容运行时与 `setup.zip`。旧版升级和首次安装验收通过后，按以下顺序发布已验收的归档，等 registry 可读取新版后同步旧客户端的别名。

```sh
npm publish <已验收的桌面归档.tgz> --access public --tag latest
npm dist-tag add agent-bridge-desktop-win32-x64@<本次正式版本> stable
npm view agent-bridge-desktop-win32-x64 dist-tags --json
```

`stable` 供已发行的桌面和安装器继续升级，每次与 `latest` 指向同一版本和归档。核对两个标签、registry 完整性和隔离安装后，再创建对应的正式 Git 附注标签并记录发布。

在仓库根目录先执行：

```powershell
npm test
npm run publish:packages
```

确认核心包和独立插件包的预检均通过、`.env` 已填写后执行：

```powershell
npm run publish:packages -- --publish
```

脚本先验证 token 对应的 npm 账号必须是 `brightlee7788`，再按顺序预检核心包和独立插件包。核心包预检检查后台入口、安装工具及无插件副本；每个插件包单独核对清单、配置 schema、依赖和构建入口。若 npm 要求一次性验证码，请按 npm 输出完成验证后重试未发布的包。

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
