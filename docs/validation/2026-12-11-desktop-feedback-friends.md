# 桌面反馈与逐 Agent 好友白名单验收

## 交付行为

第 2 页与 ABWeb 共用当前 AUN 关联事实，已关联 Agent 自动勾选；第 3 页巡检只使用当前关联。第 1 页支持首次初始化及可恢复的 Owner 修复，展示原操作凭证、发送、等待与最终共识。正式管理员已有外部 Owner 时不能覆盖转移。

“好友与申请”按各个 Agent 展示真实 Owner、显式白名单、准入策略与待办。同 Owner 内部联系人沿用新鲜共识和已有策略直接准入，不伪造人工添加记录。外部申请仅由目标 Agent 的真实 Owner 审批，批准只写该 Agent 的既有白名单。新申请在桌面运行时轮询并弹出不抢焦点的提示，不增加聊天窗口。

二进制及快捷方式遵循 `agent-bridge-desktop` 命名，中文为“Agent Bridge 桌面”。MSI 安装、升级提供开始菜单和桌面快捷方式的独立开关，默认均勾选，修复保留原选择。

## 本地最终验证

在 `feat/desktop-avalonia` 工作树执行：

```sh
TMPDIR=/tmp/agent-bridge-desktop-final-tests-20261211 npm test
TMPDIR=/tmp/agent-bridge-desktop-final-tests-20261211 node --test dist/tests-ts/aun-friends.test.js dist/tests-ts/aun-friends-plugin.test.js dist/tests-ts/aun-menu.test.js dist/tests-ts/aun-desktop-owner.test.js dist/tests-ts/installer-desktop-feedback.test.js dist/tests-ts/installer-desktop-friends.test.js dist/tests-ts/installer-desktop-owner.test.js dist/tests-ts/installer-online-msi.test.js
/home/lihui/.local/share/agent-bridge-dotnet/dotnet build desktop/AgentBridge.Desktop/AgentBridge.Desktop.csproj --no-restore
/home/lihui/.local/share/agent-bridge-dotnet/dotnet run --project desktop/AgentBridge.Desktop.Tests --no-restore
DISPLAY=:10 /home/lihui/.local/share/agent-bridge-dotnet/dotnet run --project desktop/AgentBridge.Desktop.Tests --no-restore -- --ui
git diff --check
```

首次功能整体验证 3463 项：3427 通过、36 跳过、0 失败，包含 `build:packages`。跳过项为现有 Windows 专属验证和飞书编号列表测试；本机 Linux 不能据此代替 Windows 验收。首次未设置 `TMPDIR` 的运行因测试前置条件失败，补齐环境后上述完整重跑通过。专项 120/120 通过；桌面构建 0 警告、0 错误，CLI 23 项、UI 49 项通过，差异检查通过。

独立只读复核确认：有效期内保存的好友固定决定跨到期点后可继续写完同一个结果；白名单写盘后响应中断、到期并重启仍恢复为已批准，原决定时间和凭证不变。Owner、关系版本及关联变化的检查仍保留。对应五组独立专项 59/59 通过，未发现遗留 P1/P2。EvolCore 与 ACP-APP 均仅只读参考。

## Windows 隔离 MSI 验证

`.246` 主机 `DESKTOP-HANKUMD` 已用显式 SSH 密钥完成随机产品的隔离验证：默认双入口、四种快捷方式开关组合、修复、升级、旧入口清理及卸载均通过，测试产品、快捷方式、注册表及安装目录无残留。真实 WiX 编译发现并修正重复 CheckBox 定义，升级页使用 `CheckBoxPropertyRef`。

该项仅验证随机产品的快捷方式行为；最终完整 MSI 安装结果见后文。证据归档 `/tmp/agent-bridge-windows-shortcuts-evidence.tar.gz`，SHA256 为 `e0eea6cd5e53a31527d16830fdb4a57f7978306d63e7a919fd9a84808ebea25b`。

## 跨语言载荷修复与历史身份限制

Windows 完整载荷校验另外发现默认语言影响中文依赖路径的排序摘要：同一内容在英文环境通过、中文环境失败。新增真实子进程回归先复现失败，再将摘要排序固定为生成现有清单使用的 `en-US`；固定内容、来源提交和锁文件摘要保持原值，继续严格核验每个文件。系统解压工具的中文路径兼容问题由构建环境改用 npm 自带解压模块解决；Git 换行转换后从提交读取原始字节并核对索引树，未放宽载荷校验。

追加修复后重新执行完整 `npm test`：3464 项、3428 通过、36 跳过、0 失败；手机组件专项 6/6 通过，新增中文环境子进程回归先红后绿。`.246` 对原始 523 个依赖文件的只读诊断确认系统默认 `zh-CN` 摘要不匹配，固定 `en-US` 与现有锁定摘要完全一致。

当前 SDK 0.5.47 要求新 Agent 注册时必须指定 Owner；原验收脚本尝试无 Owner 注册在本地校验阶段失败，没有注册 AID 或发出归属通知。因此“无 Owner 历史身份”的真实场景暂不能用公开注册入口准备，需要如实列为未验。已使用自身 Owner 的新隔离身份验收正常转移，不调用 SDK 私有接口构造历史状态。

## `.246` 真实 Owner 与好友闭环

从已提交源码 `41c65b4defe6fdf6cdcd1926d7055fc00796f50f` 构建桌面及维护 CLI；AUN 候选与该提交对应的插件源码一致。主机 `DESKTOP-HANKUMD` 使用独立随机身份、独立密钥库和状态目录，未对正式管理员发起归属转移。

- Owner：自身 Owner 转移至新外部 Owner，通过真实 SDK 发送一次通知；新 Owner 收到精确请求并批准。取消等待后恢复原 operation_id，最终双方锁定共识为新 Owner，安装进度和管理身份记录同步；重复查询不再发送。结果 `passed=true`，`cleanupErrors=[]`。
- 好友：两个 Agent 与 manager 建立真实锁定归属，外部申请人发送独立的加密邀请。拒绝不改名单；批准只给目标 Agent 追加申请人，第二 Agent 和原策略字段保持；申请人收到真实 Owner 经 SDK 认证的加密 `accepted`／`rejected` 正式回执。插件实例重启后名单、原决定及持久发件箱恢复；结果 `passed=true`，`cleanupErrors=[]`。
- 同 Owner 准入通过候选现有策略对象核对，未向正式桌面 Agent 发送聊天。真实 SDK 和 AUN 插件路由未经替换；测试宿主只适配隔离的本机配置，不将其称作完整 daemon／GUI 验收。

筛选后的安全证据保存在主机本轮目录内的 `owner-live-41c65b4d-4a7d5fd94c15416186f5eff1b9624328/evidence/result.json` 与 `friend-live-41c65b4d-7e968686934b4a998478c27b14a44bf5/evidence/result.json`；身份密钥目录不归档、不入库。

## 最终完整 MSI 与测试机安装

MSI 为 `agent-bridge-desktop-1.0.127.msi`，源码 `41c65b4defe6fdf6cdcd1926d7055fc00796f50f`，115069993 字节，SHA256：

```text
70bc44167b94da11fda393adf51b5d90291aa7ada580b5109722b424126965c0
```

在 Windows 真实 Git checkout 构建后，通过 MSI 管理展开，逐项核验 3331 个应用文件和官方 Node 22.16.0 归档的 2447 个运行时文件；版本、来源提交、中文路径内容均一致。便携包使用裁剪运行时，MSI 使用官方完整 Node 包，两者分别按各自清单校验，未放宽内容验证。

已有未登记的旧安装载荷带管理员文件归属，直接覆盖时 MSI 返回 1603，日志记录写入旧脚本和旧 npm 文件失败。只移开旧脚本后失败点推进到旧运行时；保留全部旧 MSI 载荷后，原 MSI 安装退出 0、两种快捷方式正确、218 个桌面文件通过核验。旧载荷和原始失败日志留在桌面之外，后台 `app`、AID 与用户状态不移动。此处是本机旧安装迁移，不能宣称对任意旧环境的覆盖都已通过。

恢复后台时发现原 `bundle.json` 记录 1.0.108，而已有后台包已为 1.0.109。核对现有包名称、干净构建提交 `7b45b5afe91ab9ec4c7d1941a622e42c8d01ba19` 后备份原文件，仅将版本记录同步为已安装值；没有替换后台包。新安装 Node 为 22.16.0，健康状态为 `ok`，AUN 为 `ready`，11 条关联及 AUN 配置／好友策略摘要与安装前一致。

配套 AUN 是本轮已验收的本地开发候选，沿用包版本 1.0.90，未作为同版本 npm 正式发布。候选入口 SHA256 为 `51f3644ab474ab3ca9c8335fff698ff75e5c07f18584e82da12585937bdc8e7e`；56 个包文件的集合摘要为 `78382c78d78ea0231108dd647f8bc7e3493e5c4971c993d5bd8250fcbe5206c1`。SDK 仍为已安装的 0.5.47，内容一致；原 AUN 前缀备份为 `auncore-backup-before-41c65b4d`。部署回读覆盖 10 个非 manager 身份：9 个成功核验，其中已有 personal-assistant 显式名单 2 条；飞书桌面身份未连接，返回单项未核验错误，不伪装为空名单。

## 快捷方式与真实界面交付

从实际桌面“Agent Bridge 桌面”快捷方式启动，用 Windows UI Automation 验证三页及托盘行为。维护 CLI 的 `status`、`scan`、`friends-status`、`inspection-status`、`network-status` 都返回有效协议 JSON；三页没有 JSON 错误。扫描结果的 10 个当前关联项全部勾选；9 个 Agent 显示真实 Owner 与显式名单，未连接的飞书桌面显示单项错误；现有 personal-assistant 的两个白名单 AID 可见。当前已核验身份的 Owner 为外部 `lihui7.agentid.cn`，不把本机 Bridge 管理权限当作其 Owner 身份，仍由真实 Owner 客户端审批。

设置页正确读取共享已关闭和已有巡检记录；本轮只查询状态，没有点击立即巡检、生成扫码凭据或向正式 Agent 发送新的聊天。窗口关闭后托盘进程保持运行，再点桌面快捷方式恢复窗口。单次观测工作集为 180768768 字节、私有内存为 100859904 字节；这不是跨框架内存基准。

用户实际桌面为 `C:\Users\molian\Desktop`。新版 MSI 先复制为暂存文件、校验并改为最终文件，再次校验后按 MSI 的工程 UpgradeCode 识别并删除旧 `1.0.126-Bridge桌面管理器.msi`；重新递归列举确认本工程只剩 `agent-bridge-desktop-1.0.127.msi`。桌面入口为“Agent Bridge 桌面”，开始菜单同名；其它工程文件未删除。

安全筛选后的机器结果见同目录 `2026-12-11-desktop-feedback-friends.json`。完整安装、界面和交付证据保留在主机 `C:\Users\molian\agent-bridge-desktop-20261210`；未归档身份密钥目录。

## 未验范围与发布边界

历史无 Owner 身份、物理手机扫码、真实好友通知窗口交互仍需人工验证；无 Owner 场景受公开 SDK 注册能力限制，未构造私有状态。隔离插件实例重启不能替代完整后台升级／回滚。本轮不发布 npm、不升级其它主机；MSI 是供 `.246` 人工测试的桌面候选，尚不能代表新电脑通过 registry 即获得本轮 AUN 候选能力。
