# .193 桌面 MSI 交付记录（1.0.144）

## 构建来源

- 桌面版本：`1.0.144`
- 源码分支：`main`
- 源码提交：`061f4fb06512e9b935add00c810844c38e93842d`
- 本地 MSI：`/tmp/agent-bridge-desktop-1.0.144.msi`
- 文件大小：`116048470` 字节
- SHA-256：`ad68289c74ff26dcc565807dc19ce7a9ea77e571df056732a333c441993013ca`

## 交付目标与结果

- 测试主机：`.193`（`DESKTOP-56VQH0B`）
- 桌面目录：`C:\Users\molian\Desktop`
- 最终文件：`C:\Users\molian\Desktop\agent-bridge-desktop-1.0.144.msi`
- 复制后的文件大小：`116048470` 字节
- 复制后的 SHA-256：`ad68289c74ff26dcc565807dc19ce7a9ea77e571df056732a333c441993013ca`
- 交付后桌面上本工程的 MSI：仅 `agent-bridge-desktop-1.0.144.msi`
- 清理记录：新版复制并校验通过后，删除了旧版 `agent-bridge-desktop-1.0.143.msi`
- 安装记录：本次只交付 MSI，没有在 `.193` 上执行安装，也没有清理用户数据

## MSI 验证记录

`.193` 的 `C:\Users\molian\agent-bridge-msi-1.0.144\verify-result.json` 记录 `passed: true`，并确认 MSI 哈希、源码提交和版本与本次交付一致。该记录包含 3331 个便携文件、218 个桌面载荷文件的验证结果，以及 1000 个新建 AID 的规则核验结果。

最终桌面文件的大小和 SHA-256 已再次从 `.193` 读取，并与本地 MSI 及上述验证记录一致。
