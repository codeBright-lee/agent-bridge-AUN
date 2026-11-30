# Codex 本地文件链接 FS 交付实施计划

用户已确认对应设计，继续在 `main` 实现。本轮按顺序执行，不改外部参考工程，不中断用户话题。

**目标：** Codex 助理回答中的本地文件链接自动交付 FS，并在 AUN 显示可点击地址和文件卡片。

**结构：** Codex 的 `agent/session/files` 读取精确线程工作目录，调用现有认证上传入口；AUN 在完整正文发送前调用该能力。复用现有附件引用校验与卡片发送，不新增依赖或共享核心接口。

## 1. 文件交付能力

- [x] 新建 `tests-ts/codex-tunnel-files.test.ts`，通过真实临时文件和 `CodexTunnelPlugin.abilities` 验证缺少 `agent/session/files` 时失败。
- [x] 新建 `src-ts/plugins/codex-tunnel/local-file-links.ts`：解析 Markdown 本地行内链接，跳过代码；读取工作目录内普通文件；校验大小和身份；上传并替换地址；失败转为普通说明，保留正常正文。
- [x] 修改 `src-ts/plugins/codex-tunnel/index.ts`，声明带 `sessionId/text` 的文件交付能力，读取精确线程的 `cwd`，不恢复或新建线程。
- [x] 覆盖中文、空格、括号、图片、同文件去重、普通网页、代码示例、缺失和超限、范围限制、取消、身份变化及上传失败。

验证：`npm run build && node --test dist/tests-ts/codex-tunnel-files.test.js`，期望新增回归从缺少能力失败变为通过。

## 2. 接入 AUN 的完整正文边界

- [x] 修改 `src-ts/plugins/aun/native-topics.ts`，增加精确 `codexFiles` 调用及返回引用校验；创建新会话后先将真实 ID 告知正文消费者，避免首轮中间正文缺少线程信息。
- [x] 修改 `src-ts/plugins/aun/index.ts`，在 `nativeTaskOutput` 的工具边界、`sendNativeThreadResult` 的最终正文及 `watchCodexGoal` 的助理正文中统一处理本地链接；文件链接转换后才按字节分片。
- [x] 用户输入、工具卡片、错误提示和历史查询保持原链路；不把它们当作文件交付请求。
- [x] 在 `tests-ts/aun-native-contract.test.ts` 与 `tests-ts/aun-native-topics.test.ts` 补调用、时序、首轮、同步、兼容与失效映射回归。
- [x] 更新两个插件说明，注明工作目录边界、公开 FS、错误处理和旧消息不自动补发。

验证：`node --test dist/tests-ts/aun-native-contract.test.js dist/tests-ts/aun-native-topics.test.js dist/tests-ts/codex-tunnel-*.test.js dist/tests-ts/aun-attachments.test.js`。

## 3. 本地验证、提交和测试版

- [x] 比较 registry、主线及 `.246/.239` 对应包的版本，选择更高的 `test` 预发布版本，并同步两包、插件、运行时清单及锁文件。
- [x] 顺序执行 `TMPDIR=/tmp npm test`、`npm run build:packages`、两包发布预检、`npm pack --dry-run`、隔离安装及入口/schema核对、`git diff --check`。
- [x] 仅提交本轮相关源码、测试、文档和清单，记录源码提交和产物哈希。

## 4. 真机验证与交付

- [x] 在 `.246` 的独立目录安装测试包并加载独立 PluginManager，不重启用户后台。
- [x] 用真实 `devproj.agentid.cn` 向隔离 Provider 发消息，要求生成中文报告并返回本地 Markdown 链接；从收到的 FS 引用实际下载，核对正文、大小与 SHA-256。
- [x] 再由第二原生连接在同一线程生成另一报告，验证后台同步也返回文件卡片和替换后的链接。
- [x] 核对所有实际加载的包文件与本地已验产物一致，保存真机记录，提交 Git。
- [ ] 验收通过后，检查 `.239` 在途任务和升级等待状态，按现有保留原生终端的方式部署；状态未知或在途回包未完成时先保留现场并报告。
- [x] 正式 npm 发布不在本轮默认范围；未经完整正式发布验收，不打正式发布标签。

## 完成依据

普通回答、工具边界和后台输出不再将可交付文件留作主机路径；文件卡片与 HTTPS 链接实际可读取；不扩大文件读取范围，不影响原生任务，失败说明包含可定位原因。所有勾选以实际命令和真机证据为准。

## 2026-11-30 验收进展

源码已提交 `46da8f5`，`.246` 双端报告与公开 FS 下载通过，记录见 `docs/releases/2026-11-30-codex-local-file-links-test.md`。`.239` 已缓存同一产物并请求标准升级；绑定维护线程仍为 `active`，插件管理器正在等待原生任务和在途回包结束，未强制重载。最终部署结果由 `/tmp/codex-file-links-20261130/239-deployment.json` 记录。
