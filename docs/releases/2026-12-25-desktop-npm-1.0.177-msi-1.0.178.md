# Windows 桌面 1.0.177 发布与 MSI 1.0.178 验收

本轮发布了桌面 npm 包 1.0.177，并修复了在线 MSI 在旧启动任务迁移阶段的脚本转义错误。npm 包仍使用 1.0.177；1.0.178 是 MSI 安装器版本，继续从 `stable` 下载桌面 1.0.177。

## 发布追溯

- npm 包：`agent-bridge-desktop-win32-x64`；上一稳定版本 `1.0.171`；新版本 `1.0.177`。
- npm 构建源码：`main` 提交 `1e050d7764484e4088d79f7b2217aa714ff2a45a`；附注标签 `agent-bridge-desktop-win32-x64@1.0.177` 已创建并推送。
- npm 归档：66,087,120 字节、54 个文件；SHA-1 `e6208648c853a0c086b245808578d98badee4d0f`。
- SHA-512 完整性：`sha512-E7ZKNOM6MSsyz8XTz3Xa2lJe/CNR52WsGdRovmeGu8QdBO5suXa+FHU9sY0+mpg9RfW5CwshLAxHRTxPbh8ivw==`。
- registry 复核：`stable=1.0.177`、`latest=1.0.170`；版本、`gitHead` 和完整性与冻结候选一致。registry tarball 在 `.141` 隔离目录实际安装并加载 `payload/maintenance/common.js` 成功。

## MSI 修复

177 MSI 在 `.141` 返回 1603。MSI 日志显示失败动作是 `PrepareLegacyStartup`，原因是构建器把 JavaScript 兼容脚本先做 XML 实体编码后传给 WiX；WiX 变量注入位置不会再次解码，Node 实际收到 `&apos;` 和 `&gt;`，报 `Unexpected token '&'`。

提交 `d92755a1b409e88977e9099397529c25cf0c5a86` 将该变量改为原文传递，并新增 Windows 回归：构建 MSI 后通过 `WindowsInstaller.Installer` 读取 `PrepareLegacyStartup` 的 `CustomAction.Target`，逐字比对命令并拒绝残留 XML 实体。T3 只读审查未发现 P1/P2。

修复后的 MSI：

- 版本：`1.0.178`
- 源码提交：`d92755a1b409e88977e9099397529c25cf0c5a86`
- 文件：`agent-bridge-desktop-1.0.178.msi`
- 大小：1,286,144 字节
- SHA-256：`55d121ab216bf795eb691bd8e9973c76b9e186b1cf40c4e0f5625d5deff3b79a`

## 真机验收

- `.246`：1.0.177 桌面正式切换后，后台 PID `26872` 未变，AUN health 为 `ready`；本轮创建的四个临时 Windows 任务已删除，`aba` 和办公客户端进程未被清理。
- `.193`：原更新器从 1.0.171 经 npm `stable` 自动升级到 1.0.177；50 个桌面载荷文件摘要全部匹配，后台 PID `13616` 未变，AUN health 为 `ready`。
- `.225`：原更新器从 1.0.171 经 npm `stable` 自动升级到 1.0.177；50 个桌面载荷文件摘要全部匹配，后台 PID `29228` 未变，AUN health 为 `ready`。
- `.141`：桌面只保留一个 MSI，已替换为 `agent-bridge-desktop-1.0.178.msi`。静默安装返回 0；MSI 日志记录产品版本 1.0.178、安装成功状态 0。安装后桌面载荷为 1.0.177，后台 health 为 `ready`，12 个身份和已有绑定保留，`aba` 已指向 Node `entry.js` 且不含 PowerShell。

## 测试边界

- 177 发布前完整测试：4,091 项，4,041 通过、0 失败、50 跳过；`.246` Windows 专项和桌面切换、失败恢复专项通过。
- 修复提交后的 Windows 实际 MSI 命令回归：1 通过、0 失败。
- 修复提交后的完整 `npm test`：4,056 项，3,712 通过、293 失败、51 跳过。失败集中在 AUN 绑定测试，统一报 `The "path" argument must be of type string. Received undefined`；这不是本轮 MSI 转义改动产生的失败，因此没有以该结果宣称完整测试通过，也没有重新发布 npm 包。
