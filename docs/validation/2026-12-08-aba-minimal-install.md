# ABA 精简安装验证记录

日期：2026-12-08（北京时间）

源码提交：`7964cbda7b56d6b2f7e3505cfa548d65ddf0ae24`

## 交付内容

- npm 主包：`agent-bridge-aun@1.0.107`，完整性 `sha512-vEinJIEq359DU4IwOZ+I8in4k2Y9U+oradqxSXpE77Y154Sef9zDCIavYVJAfFBYM+4MmFt7IqqaVfH8BzQV9w==`。
- AUN 插件：`agent-bridge-auncore@1.0.88`，完整性 `sha512-xONRZvaFcRgiFLZ7gPe7hRjyAyjN22J55HItIAUg6b3vhTkq5CNwtgvvr5sekbZ8ZDxFDvW/gAfB2vv4W7bJcA==`。
- ABWeb 插件：`agent-bridge-abweb@1.0.32`，完整性 `sha512-1ew/xvdnLPPji1FgRfCgZGHDB6lfzfCQjhUw1165uq1moBi4g5qXLH5IxOTFvACR4gsChbEa/AH2V9L14uNQDw==`。
- 主包 npm 压缩包为 395,468 字节、126 个文件；插件目录只有 `aun`、`abweb`、`manager`。Feishu 包和 SDK 均不在离线主包内。
- Skill ZIP：[agent-bridge-install.zip](/home/lihui/dev-lih/agent_bridge/.worktrees/aba-minimal-install/dist/installer/agent-bridge-install-1.0.112/agent-bridge-install.zip)，356,269 字节，SHA-256：`759d7ad982b1789417081ca73ea1a1ec99c632bc798aa7d762f4f05f514a5a18`，来源提交与上述源码提交一致。
- Windows helper SHA-256：`03dedc62d045c980974dec76220b9e0bd5694375d267291a518c9f64c0f23dfa`。ZIP 包含安装 Skill 和运行模块，不包含后台、桌面插件或 Node.js 运行时。

## 本地验证

- `TMPDIR=/tmp/aba-install-20261208 npm test`：2,921 项，2,889 通过、0 失败、32 跳过，耗时 91 秒。
- `npm run publish:packages` 完成包构建与发布预检；主包及插件的入口、清单、版本和预期文件检查通过。未发布 npm。
- 主包与 AUN tarball 在隔离目录安装成功；AUN、ABWeb、manager 插件入口加载成功，`aba --help` 正常。
- 生成 ZIP 后，`7z t` 检查通过；安装入口 `--help` 正常。
- `git diff --check` 通过。

## `.246` 真机验证

测试主机：`DESKTOP-HANKUMD`。安装使用上述提交构建的本地 npm tarball，目标为新建的用户目录隔离环境。

- 核对主包、AUN、ABWeb 的 npm tarball 完整性；候选集合不含 Feishu。
- 在 Windows 实际加载 AUN、ABWeb 和 manager；确认离线 `plugins` 目录仅含 `abweb`、`aun`、`manager`，不存在 Feishu 目录或 Feishu 生产 SDK 依赖。
- `aba --help` 和 Skill `--help` 正常。Skill `--preview --owner owner.agentid.cn` 在隔离状态目录通过 helper 完整性和来源清单核验，未下载软件、停止后台或修改身份。
- 后台健康检查、停止后重启、包名迁移和健康失败回滚通过；测试结束时主机原有后台健康状态仍为 `ok`。
- Windows helper 的 SID、已安装应用和进程只读查询通过；`task-run-batch /Query /FO CSV /NH` 退出码为 0。桌面发现函数只读探测到 WorkBuddy、QwenWork 和豆包。
- 5 项 Windows PowerShell 回归通过：自动关联、桌面检测、安装退出清理、安装回滚、安装向导基础流程。

## 尚未完成的发布验收

- `windows-installer-completion.test.ps1` 会显示真实完成窗口；SSH 会话没有可交互桌面，本次未运行。
- 未执行真实 AUN Owner 批准或桌面 Agent 对话闭环。npm registry 当前 `agent-bridge-aun@1.0.106`、`agent-bridge-auncore@1.0.87`；新包尚未发布，因此不能据此宣称联网正式安装闭环完成。
- 测试主机未找到 WiX `wix.exe`，本次没有生成 MSI。
- 未发布 npm，也未升级其它主机。
