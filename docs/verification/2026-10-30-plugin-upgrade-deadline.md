# 插件升级两小时上限验证

## 范围

在 `main` 实现用户确认的规则：候选插件校验通过、开始停止旧实例后，最多等待旧任务两小时；到期取消 bridge 持有的调用，最多额外等待五秒清理，再继续替换。自然完成不强制取消，失败仍恢复旧插件。普通停止、重载和 daemon 自身升级不套用此期限。

本次修改核心调用、通道回传和实例路由清理，并为千问、豆包、ChatGPT 增加升级时保留桌面的停止选项。没有改动版本号，没有发布 npm，也没有访问或操作 `.225`、`.141`、`.246`。

## 回归证据

使用 Node `node:test` 的虚拟 `setTimeout`、临时真实插件目录和缓存候选；npm 版本查询使用替身，不访问 registry。没有将两小时墙钟等待或远程通信称为已验证。

- 两小时减一毫秒时保留旧任务，不提前调用可能取消工作的停止钩子；最后一毫秒后收到 `PLUGIN_UPGRADE_WAIT_TIMEOUT`，新版可调用，日志有等待期限及超时码。
- 覆盖及时完成、忽略信号的旧任务及清理、迟到回复拦截、旧路由不能注销新版、旧上下文不能继续调用插件。
- 覆盖模型来源、AUN 入站、插件间调用、个人助理子 Agent、新建会话的取消传播。
- 文本与附件回传挂起时，超时释放来源忙碌状态，不将迟到结果记为成功或写入归档；FS 上传结束后取消不会发送附件或降级下载链接。
- 新版启动失败能回滚，下一次升级重新计时；旧版停止钩子抛错也恢复旧版本，不遗留在 `stopping`。
- 千问、豆包、ChatGPT 升级清理保留桌面；普通停止或重载保持原有行为。测试使用注入客户端和进程终止替身，没有操作真实桌面。

新增断言先在缺少对应修复的实现中失败：三个桌面插件仍调用退出或重启；核心未传递保留桌面的选项；旧清理抛错遗留 `stopping`。修复后通过。附件挂起测试在修复前未正常结束，修复后文本和附件两个回归均通过。

## 本地执行结果

环境：Linux，Node `v22.22.2`。

| 命令 | 结果 |
| --- | --- |
| `npm run build` 后执行 `node --test dist/tests-ts/plugin-upgrade-deadline.test.js` | 13 通过，0 失败、取消或跳过 |
| 升级期限、插件管理、AUN、模型取消、通道会话、千问、豆包和 ChatGPT 八个测试文件的最终专项 | 272 通过，0 失败、取消或跳过 |
| `npm test`（含打包构建及全部测试） | 851 项，847 通过、4 跳过，0 失败或取消 |
| `npm run build:packages` 独立复跑 | 退出码 0 |
| `git diff --check` | 退出码 0 |

完整测试的四个跳过项均由现有 `process.platform !== "win32"` 条件决定：Windows CDP 桌面进程清理、自定义安装目录识别、安装向导隔离旧后台、卸载顺序。当前 Linux 无法执行这些真机专属测试；没有新增跳过项。

最终专项命令：

```bash
node --test dist/tests-ts/plugin-upgrade-deadline.test.js dist/tests-ts/plugin-manager.test.js dist/tests-ts/aun-plugin.test.js dist/tests-ts/model-provider-cancellation.test.js dist/tests-ts/channel-sessions.test.js dist/tests-ts/qwenwork-plugin.test.js dist/tests-ts/doubao-plugin.test.js dist/tests-ts/chatgpt-plugin.test.js
```

## 未执行的发布验收及限制

本次只提交实现与本地验证，没有执行 npm 发布预检、registry 完整性核对、隔离安装正式包、指定 Windows 主机的真实升级/回滚闭环或两小时实际等待。因此不具备发布或部署完成的结论，远程后台也未因本次工作生效。

强制结束的是桥接任务与等待。桌面原生生成及忽略信号的旧插件可能继续，已经提交给外部系统的发送、文件写入等副作用不能撤销。旧版千问、豆包、ChatGPT 可能忽略新增可选停止参数；发布前需配套核心和插件一起完成真实验收，不能只部署核心后声称旧插件保证不重启桌面。
