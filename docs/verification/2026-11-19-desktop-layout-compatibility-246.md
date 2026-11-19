# 桌面布局兼容性与千问 2.1.0 验收

源码提交：`bb91d5f`。真机为 `molian@192.168.31.246`，主机名 `DESKTOP-HANKUMD`。

## 布局样本

脱敏布局样本保存在 `tests-ts/fixtures/desktop-layouts.json`。`.246` 本轮记录了以下当前版本；ChatGPT/Codex App 没有可连接页面，因此只保留未知版本的代码基线。

| 桌面 Agent | 样本版本 | 验收范围 |
| --- | --- | --- |
| 千问办公 | `2.1.0-26111801` | CDP 页面、首页任务身份和插件更新后的会话读取 |
| WorkBuddy | `5.11.3` | 只读控件样本，未做本轮消息往返 |
| 豆包 | `2.35.8` | 只读控件样本，未做本轮消息往返 |
| DSH | `0.2.1-rc.3` | 只读控件样本，未做本轮消息往返 |
| ZCode | `3.16.3` | 只读控件样本，未做本轮消息往返 |

运行时仍按原生任务身份、语义控件和已验证旧布局逐层判断；版本号用于定位回归样本，不单独决定发送路径。未知或有歧义的布局会拒绝提交。

## 千问真机结果

客户端 User-Agent 为 `QwenWorkCN/2.1.0`，可执行文件目录为 `2.1.0-26111801`。CDP 端口为 `9228`，进程 PID `9492`。

更新前只读探针确认：一个匹配且可见的输入框、输入为空、没有生成任务、消息数为零；React 首页标记为 `homepage=true`、`artifactNewTask=true`，并存在尚未落库的预分配任务 ID；本地身份检查成功。修复只在这些首页标记、唯一编辑器和零消息同时成立时清除预分配 ID，并继续验证身份 scope。

通过 ABWeb 的标准插件更新接口安装候选 `agent-bridge-qwenwork@1.0.40-test.20261119.2`，后台返回 `ready`。升级前后 Qwen 桌面 PID 保持为 `9492`，CDP 端口仍可用。用已安装插件再次执行 CDP `healthCheck()` 和 `currentSessionId()`：均成功，首页会话标识保持未绑定状态，未触发 `IDENTITY_OWNER_MISMATCH`。没有发送聊天消息或点击桌面控件。

用户授权退出并带 CDP 重启后，复核发现当前千问进程 `9492` 已带 `--remote-debugging-port=9228`，`9228` 正由该进程监听，且子进程使用原数据目录 `C:\Users\molian\AppData\Roaming\QwenWorkCN`，因此没有重复退出或重启。只读 CDP 复查确认当前 UA 为 `QwenWorkCN/2.1.0`：旧编辑器选择器匹配 0 个，新语义编辑器匹配 1 个且可见，hero composer 匹配 1 个，发送按钮可识别但因输入为空而禁用，页面没有消息节点。这验证了当前新版布局识别，没有验证 AUN Peer 往返。

候选包完整性：

```text
npm tarball SHA512: sha512-5dRFbqxoQdR1+aW1QFsWV7JgBXBTsfBpXW8vkUEzOojLIh61/Zosmm7sBvkab4G7ougSXkIC05AevgD5Llb/tg==
安装文件数：17
本机与 .246 安装目录 SHA-256 汇总：87291723febfd44bd255352fe9e119dbb32d9ee1b0510aeff3be05204965469e
```

该版本仅为 `.246` 测试候选，未发布 npm。当前 AUN 联系人准入未允许 `devproj.agentid.cn`，因此没有执行 AUN Peer 消息往返；本验收不能证明跨 AUN 通信成功。其余桌面 Agent 本轮只完成布局采样，未逐个发送消息。

## 本地验证

- `npm run build`：通过。
- `npm test`（设置本轮 `TMPDIR`，包含 `build:packages`）：2252 通过、18 项 Windows 条件测试跳过、0 失败。
- 千问任务状态与布局样本专项：31 通过、0 失败。
- 候选包 `npm pack` 和本机隔离安装、入口加载：通过，包内 17 个文件。
- `git diff --check`：通过。
