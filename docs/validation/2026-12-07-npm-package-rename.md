# npm 总包与 AUN 插件改名验收（2026-12-07）

源码提交：`88ed3f025a8e95d6e2d5317db95243d6c9683832`。本轮只生成隔离候选包，未发布 npm、未打正式发布标签。

| 用途 | 原包名 | 新包名 | 候选版本 |
| --- | --- | --- | --- |
| 总包 | `mu-agent-daemon` | `agent-bridge-aun` | `1.0.104-test.20261203.1` |
| AUN 独立插件 | `agent-bridge-aun` | `agent-bridge-auncore` | `1.0.85-test.20261203.4` |

AUN 插件 ID 保持 `aun`，显式声明 `agentBridge.id`。已有配置、AID 关联和用户目录未迁移。旧插件只在发现已有安装时兼容读取，更新目标为 `agent-bridge-auncore`；插件目录和安装入口不再将总包名作为插件安装目标。

## 本地验证

- `TMPDIR=/tmp/agent-bridge-rename-session npm test`：2895 项，2866 通过、0 失败、29 项按现有条件跳过（Windows 专项等）。相关安装专项另在 `.246` 执行。
- 两个包分别执行 `node scripts/publish-packages.mjs --only=<包名>`，预检通过；命令未传 `--publish`。
- `npm pack` 后在全新目录实际安装两个 tarball，检查总包名称、构建提交与干净标记、CLI 加载，以及独立插件声明与运行时 ID/版本；通过。
- 代码审查及额外的旧托管 AUN 升级成功、失败回滚、两种结果后的重新发现验证通过。
- `git diff --check` 通过。

一次完整测试中的既有 Windows Terminal 模拟用例出现并发启动顺序偶发失败；该文件单独复跑 4 项全通过，最终整套复跑结果如上，未修改该用例或终端实现。

额外尝试 `mab --self-test` 时因本机未安装 DSH 桌面客户端而失败，该命令会调用 DSH。包名验收采用 CLI 无参数加载（预期退出码 2）及下述真实后台验收。本轮未做 DSH 业务闭环、未生成或安装 MSI。

## 产物完整性

- `agent-bridge-aun-1.0.104-test.20261203.1.tgz`：1895538 字节、720 个发布文件。
  完整性：`sha512-Ub/0M5FHxrFQQUeUrivATQ7J0i0XH2btOIMeFo+HBUCF0PCiSwA37wEOsAVpcmnQqMY2FBaWAsv71Hh5DRd6YA==`。
- `agent-bridge-auncore-1.0.85-test.20261203.4.tgz`：226517 字节、52 个发布文件。
  完整性：`sha512-9STDu5sMEjeX+uthE9Ck+jHRyDJBW83SDiOgLjXyNRPpptPfMyBNlesKrfJRneDLMPWmToHLxFw8glhtsIkyaA==`。

## .246 真机验证

验收目录：`C:\Users\molian\agent-bridge-validation\20261207-package-rename-88ed3f02`。只使用该目录中的安装、状态和 AUN 身份库，未写入在线安装、在线状态或 `.evolcore`。

- `installer-node-windows.test.js`：3 项通过、0 失败、0 跳过，覆盖安装路径、真实无业务进程识别和精确退出、卸载选项及两个旧目录中已改名总包的清理。
- `windows-installer.test.ps1`、`windows-installer-rollback.test.ps1`、`windows-uninstall-options.test.ps1`：通过，覆盖新包名安装、迁移回滚和卸载的数据/关联保留选项。
- 实际候选包后台验收：通过。真实 npm 安装并核验两个包的完整性、加载独立 AUN 插件；使用空身份库启动、正常停止和重启后台；将旧包名在同版本下迁移到新总包，并强制健康失败验证回滚后再次启动；最后成功迁移。未创建 AID，验收进程及升级锁已清理，在线 `26107` 服务保持健康。
- 执行时间：北京时间 16:50:26–17:00:08。结果见 [原始验收记录](npm-package-rename/2026-12-07-246.json)。
