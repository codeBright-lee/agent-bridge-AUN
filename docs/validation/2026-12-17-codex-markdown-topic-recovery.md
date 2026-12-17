# Codex Markdown 附件与原话题恢复验收

## 问题与修复

`.239` 的 `codex-tunnel239.agentid.cn` 在新话题收到 `AUN跨Agent任务闭环分析.md` 后，调用 `agent/session/run` 立即被参数校验拒绝。AUN 把普通文件传入了仅接受图片的附件契约；模型没有收到该轮请求。

源码提交：`6df99acd73f6dbbf34f079226d5e679dab0f65b9`，提交说明为“修复 Codex 话题读取 Markdown 与首轮失败续聊”。修改位于本工程 AUN 插件及回归测试，没有修改 EvolCore 或 ACP-APP。

- Codex 原生话题的 Markdown 附件按 UTF-8 解码，作为资料加入任务正文；图片继续走图片附件。
- 不支持的文件、非法 UTF-8 和合计超过 20,000 字符的正文明确报错。
- 原生会话创建成功后，在执行首轮前保存会话 ID；首轮失败后的续聊复用该会话。
- 首轮完成后跳过已保存的相同会话映射，避免再次绑定触发 `INVALID_STATE`。

## 本地验证

在主线 `b60d7b6a067c3217e39367e563d1ed2ae72ad6f1` 加本次七个文件的隔离源码中验证：

| 检查 | 结果 |
| --- | --- |
| 完整 `npm test`，包含 `build:packages` | 3721 项，3679 通过、0 失败、42 跳过 |
| AUN 发布预检、隔离 npm 安装与加载 | 通过 |
| `git diff --check` | 通过 |

跳过项包含需要 Windows 环境的进程、安装器及终端用例，以及既有显式跳过的飞书用例。未把并行安装器改动导致的工作区全测失败计作通过。

候选包为 `agent-bridge-auncore@1.0.97-test.20261217.3`，SHA-256 为 `496c444ea99ca53546bfe6c4897a21bce1964922e3be072b07a75fbb42cbe937`。

## `.246` 真实验收及边界

通过独立交互用户测试环境，使用真实 AUN、FS、候选 `AunNativeTopics` 和真实 Codex 能力处理器，完成了 Markdown 读取、加密回包和同会话续聊。隔离测试的收件路由由验收脚本提供，不代表在线 AUN 整包升级已完成。

- Peer：`devproj.agentid.cn`；测试 Provider：`sdk31-246-100932.agentid.cn`。
- AUN 话题：`thread-1a0e5f44-4875-4077-a9e2-aee72008991a`。
- 原生会话：`01a28357-ffbb-7de0-9c00-cf3e0273174f`。
- 仅新建一次原生会话，先后调用两次 `agent/session/run`，两次均返回附件中的正确校验码。
- 首轮约 11.5 秒，续聊约 9.6 秒。

在线 AUN 的标准升级因等待原生任务结束而超时，未宣称整包升级成功。最后一次管理 API 健康核对连接失败，原因未在本轮确定，没有为此强制停止或重启其他任务。隔离验收使用的 Codex 运行时和配置备份保存在 `.246` 的 `.agent-bridge/verification/markdown-codex-0167`，原生测试服务位于 `.codex-md-test`。

## `.239` 修复部署与真实对话

`.239` 当前仍运行旧的独立包 `agent-bridge-aun@1.0.85-test.20261203.4`。为避免身份库迁移，本轮只向该包回移本次 `index.js`、`native-topics.js` 修复，没有宣称升级为完整的 `1.0.97`。原包及话题数据备份在：

`/home/lihui/.local/share/agent-bridge/verification/markdown-backport-6df99acd`

回移时补齐了源码已有的“提前保存后跳过重复绑定”判断，并重新验证：

- 九项相关专项用例全部通过。
- 旧运行时代码运行当前 122 项契约测试：修复前 112 通过、9 失败、1 取消；修复后 114 通过、7 失败、1 取消。失败集合没有新增，减少的两项恰为 Markdown 首轮及首轮失败续聊回归。其余失败是旧运行时与当前契约测试的既有差异，未将此结果描述为完整通过。
- 使用 `devproj.agentid.cn` 对在线 `codex-tunnel239.agentid.cn` 发真实 Markdown，收到正确校验码；第二轮在同一话题要求复述，仍返回正确校验码，两次均为加密回包。
- 测试话题：`thread-61062d55-ad50-43f7-970a-4a6ee24d2938`；原生会话：`01a28362-e0c6-7bc0-b3ab-726170af505c`。
- 首轮约 17.6 秒，续聊约 16.0 秒。
- 后台 `mab` 保持运行，AUN 和 Codex Tunnel 均为 `ready`；原 Codex 终端没有关闭。

最终运行文件 SHA-256：

- `index.js`：`a215db15b6278cb079e530bed85e84e4fb20c633b2c86b83c5b27bb95d83bb4d`。
- `native-topics.js`：`46ca3364be281ae4cfaa735e7cfd8d851f029677ced437b34072686e7dd44d86`。

## 原话题已继续运行

- AUN 话题：`thread-1797497089534-3276-99b4`。
- Peer：`lihui7.agentid.cn`；Provider：`codex-tunnel239.agentid.cn`。
- 原生会话恢复为 `ready`，ID 仍为 `01a2832d-dabd-73a1-9f2e-0fac1b6191e7`。
- 通过 Provider 自己的 AUN 历史只读接口取回原消息 `1797497147981-000d-b9a6` 的附件引用，下载原 Markdown 并校验 SHA-256：`fafe499db43d55abf70928b0c4ca5ef433241590d967d71921213c0f8abd3214`，大小 6496 字节；没有要求用户重传。
- 确认原生会话空闲且尚无首轮正文后，于 `2026-12-17T09:50:30Z` 向同一原生线程补投原请求及恢复文件路径。原生轮次 `01a28369-0ecb-7340-a354-eeedf446c81d` 返回 `inProgress`；没有新建替代会话。
- `09:51:31Z` 原 AUN 话题已记录助手的排查说明；随后记录了 `shell` 工具调用开始与完成。确认恢复后的正文及工具事件已经回传 AUN。

截至验收记录，原用户任务继续运行中；这表示请求恢复成功，不代表文档中要求排查的后续业务修复已经完成。本轮没有发布 npm。
