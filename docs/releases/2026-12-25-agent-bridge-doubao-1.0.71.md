# agent-bridge-doubao@1.0.71 发布记录

- 上一正式版本：1.0.70。
- 新版本：1.0.71（npm dist-tag：latest）。
- 构建源码：main 提交 ea381f4bdf8d1a2f66c9d7e0c961407fc5fe4f6a。
- 修复：后台新建豆包原生任务后展示对应会话，让手机提交的“允许/拒绝”能找到原生授权组件，并将完整结果交回原手机会话。保留原会话、凭证和原生回执验证。
- npm 完整性：sha512-z7URICHSI1hGZrXET9QEzdweTcMqcHeuVYxQUzSpHjfcE5/BJ9DHvD7jc3zLDWgz9t1vWq6f2ct5A9DZUHZ+rg==
- 冻结 tarball SHA-256：c621e9da158134afdeee334b95463a4256fc9ffd542fe6ed70d4091f24bdcddc
- 相对上一正式 tarball：新增 0 个文件，修改 4 个文件，删除 0 个文件；变化仅为原生任务修复、包清单和运行时版本。
- 相对已验收测试包 1.0.71-test.20261225.1：3 个文件仅修改版本声明，执行代码相同；干净构建移除了测试目录残留的未引用旧技能副本，现用 `skills/doubao-desktop-layout-author/SKILL.md` 保持不变。
- 发布前验证：完整 `npm test` 共 4116 项，4065 通过、51 因平台条件跳过、0 失败；豆包专项 211/211 通过；`npm run build:packages`、包发布预检、`git diff --check`、`npm pack --dry-run`、隔离安装、入口实例化、配置 schema、依赖和版本检查均通过。构建使用已提交源码快照，未带入工作区其他未提交改动。
- registry 复核：版本及 latest 已确认，官方 tarball 与冻结包逐字节一致；从 registry 下载后重新隔离安装，262 个文件 SHA-256 全匹配，专项复测 211/211 通过。
- 手机真机验收：测试包已通过 ADB 在手机实际发送任务、选择并提交“拒绝”和“允许”；拒绝未执行桌面操作，允许后成功读取桌面时间，两条完整结果均回到原手机会话；两条 outbound completed，desktop-acp 无 pending，手机无残留选项或停止按钮。正式包与该测试包的授权执行代码摘要一致。
- .246 正式升级：通过插件更新入口从 1.0.71-test.20261225.1 升至 1.0.71，状态 ready，CDP 正常（61331），262 个包内文件摘要与 registry 包全部一致，其他插件版本和状态没有变化。升级前备份：`C:\Users\molian\.agent-bridge\verification\doubao-release-1.0.71\backup-before-update`。
- 原生任务模块 SHA-256：e2c8ee9f890cb0eaa48dd3a7a92b56c83199f41d90a908b6a760d01e21f2b0ac。
- 发布验证记录：/home/lihui/.local/state/t3code-aun-verification/doubao-release-1.0.71-dt8anyyf
- 手机闭环证据：/home/lihui/.local/state/t3code-aun-verification/phone-auth-final-20261225T075914Z/验收结果.md

已知遗留：原生授权长时间未回答并超时后，手机可能保留旧卡，插件也可能残留待授权缓存；此次发布未修复该恢复路径。本次未重新打 APK，未发布其他 npm 包。
