# MSI 1.0.76 使用旧后台的真机排查

## 原因和证据

`.246` 的安装日志显示，2026-10-27 18:25:42 完成 npm 安装，18:26:26 关联 `209530905.agentid.cn`，18:26:42 DSH 保存配置时报 `additional properties`。后台日志随后在 18:31:25 记录 `currentVersion=1.0.70`、`latestVersion=1.0.71`，18:31:42 才自动升级成功。因此关联时没有运行 AUN 1.0.35 的原 Agent 停用代码；升级不会重做之前的显式关联。旧 DSH 1.0.10 的 schema 也不接受新安装器提交的 `executablePath`。

另有核心 1.0.66 的旧后台位于 `C:\Users\molian\agent-bridge-pa-test-20261027\package`，其 AUN 为 1.0.34、DSH 为 1.0.10。原清理逻辑只识别 npm 安装路径，漏掉该实例。计划任务还保留旧目录，安装时更新任务被拒绝后只记警告，因此旧版还能再次启动。

## 修复

- 继续安装 `mu-agent-bridge@latest`，安装后检查核心包名及版本；若低于包含所需后台修复的 1.0.71，自动按精确版本补装并再次核对，失败时停止关联。
- 通过 `dist/src-ts/cli.js` 路径及 `package.json` 包名确认解包、源码目录的 mab 后台并结束；只自动删除 npm 安装目录，不删除用户测试目录。
- 旧计划任务更新失败时请求 Windows 管理员授权；取消或更新失败时中止，避免静默保留旧入口。
- 安装日志记录实际核心及全部加载插件的版本。

## 验证

- 先在 `.192` 复现并观察失败：旧 npm latest 未被补装、解包目录后台未结束、计划任务更新失败后未修正入口。修复后 Windows 安装向导与客户端检测脚本全部通过。
- `npm run build:packages` 成功；AUN、DSH、控制 API 和安装资源相关测试 87 项，84 项通过、3 项平台跳过、0 失败；`git diff --check` 通过。
- `.246` 的计划任务已更新到全局核心 1.0.71，旧测试目录后台已结束。另以真实 Node 进程运行一个标记为旧解包包的隔离夹具，再调用新向导中的原始清理函数：实际结束全局旧后台和夹具后台，确认测试目录未删除，最后重新启动新版计划任务。
- `.246` DSH 1.0.11 成功接受 `executablePath`，启动成功；使用与安装器相同的 HTTP 安装验证请求，真实模型回复“安装验证成功”。测试后恢复无路径配置状态，避免下一次安装跳过原来失败的路径保存步骤。
- `.246` 实际运行仓库脚本 `tests/windows-aid-takeover-live.test.ps1`，先通过真实 ec 命令复现所选 AID 启用 Claude 的条件，再调用安装器相同的 `PATCH /api/plugins/workbuddy/aid`。原 Agent 被停用、ecagent 路由正确，其它 AID 配置哈希不变。`finally` 恢复 Claude 启用状态和 AUN 配置，重载成功，恢复文件哈希一致。
- 真机脚本备份与结果：`C:\Users\molian\AppData\Local\Temp\mab-aid-takeover-live-deadc7d1f5f54f50b720f275a11e0e9c`。额外保留测试前当前配置备份目录 `C:\Users\molian\AppData\Local\Temp\mab-before-live-e799a7f2df7647099f36215df4aef3cb`；备份仅留在远端用户临时目录，未加入仓库。
- npm `latest` 已再次确认是含全部十个插件的核心整包 1.0.71；本轮只修改安装器与测试，无需重复发布未改变的 npm 包。
- MSI 1.0.77 在 `.192` 使用 WiX 构建，解包后的三个安装脚本与源码逐字节一致。SHA-256：`1ABD5C68A6329AA8280CE48E39A96DACDFDD821F0EBC16D5DCE38C9D5FE668F0`。

未执行整套 MSI 图形向导及 peer 端双回复复测；原 Claude 按要求恢复启用，以便再次安装验证自动接管。
