# Bridge AID 六位命名与重名重试验收

日期：2026-12-10（北京时间）。主机：`molian@192.168.31.246`，`DESKTOP-HANKUMD`。

## 验收产物

- 源码提交：`f1708784b6752749d086bc253a38f97733d237f4`；隔离构建清单 `dirty=false`。
- AUN 隔离候选：`agent-bridge-auncore@1.0.90`，压缩包 SHA-512：`ZGk1BgInPQZ+P1q/0kap55ndBKOOyn5u0GhNmL66tt8mML/GVqZJedlHEmX4TdVk+AbtAyXuJkFT+JZrdUiGCQ==`。仅在 `.246` 候选目录实际安装，未发布 npm，也未替换在线后台。
- `.246` 的 Windows PowerShell `tests/windows-installer-automatic.test.ps1` 完成；日志为 `C:\Users\molian\ab-aid-retry-f1708784\powershell-tests.log`，覆盖六位格式、明确重名换名、重试上限和既有关联保护。

## 已存在 AID 的真实冲突重试

- 使用 `.246` 已存在的 `bridge246.agentid.cn` 作为首次候选。隔离 AUN 插件通过 SDK 注册后返回 `IDENTITY_CONFLICT`；后台回传 `code=AID_NAME_TAKEN`、`stage=register`、`created=false`，没有为冲突身份发 Owner 请求。
- 安装器随后重试 `bridge-kwn9ek.agentid.cn`，其格式符合 `bridge-` 加六位小写字母数字；续装时再次调用同一 AID 以恢复连接，没有第二次提交归属申请。
- 隔离测试 Owner `proof-owner-aa0e136d756d.agentid.cn` 收到并批准操作 `782ee7d9-6940-45b4-9d2d-0729f0ae2632`。状态返回 `completed`；重启测试插件后续装成功，`resumedWithoutResend=true`。
- `.246` 在线 AUN 配置前后 SHA-256 均为 `bd3db624d180204cff2251b130306a5e0ba128f5e47c074ebfe311e20f6bdb55`。隔离结果文件：`C:\Users\molian\ab-aid-retry-f1708784\run\result.json`；维护日志为同目录 `run\Local\mu-agent-bridge\maintenance.log`。

## 隔离测试记录

- 首次远程启动把 Node 的诊断输出误当成 PowerShell 终止错误；它在独立状态目录创建 `proof-owner-c55db35aa880.agentid.cn` 后中止，尚未尝试重复的 Bridge AID。随后修正为分别收集标准输出和错误输出，第二次完整验收通过。
- 这次中断留下的测试身份和最终验收身份都保留在 `C:\Users\molian\ab-aid-retry-f1708784\run` 隔离密钥库中，没有删除其私钥或尝试注销网络 AID。在线后台、其 AUN 配置和桌面客户端未被替换或重启。
- 该目录使用未发布的 `1.0.90` 候选，只用于本次隔离验收；没有部署到 `.246` 正式后台或其它主机。
