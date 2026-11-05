# AUN 旧 AID 修复命令 `.246` 真机验收

- 主机：`molian@192.168.31.246`
- 候选包：`agent-bridge-aun@1.0.45-sdk0531.5`
- 测试身份：已连接并已有合法 Owner 共识的 `sdk31-246-100932.agentid.cn`
- Owner：`209530905.agentid.cn`

使用候选插件的隔离运行目录执行 `mab aun repair-old-aids` 等价命令。隔离运行使用现有 AUN 密钥库和真实 SDK，只创建临时插件数据目录；没有改动正式 daemon、桌面 Agent 或正式配置。

结果：

```json
{
  "scanned": 1,
  "repaired": 1,
  "pending": 0,
  "skipped": 0,
  "failed": 0,
  "cancelled": false,
  "status": "repaired",
  "directorySync": "synced"
}
```

命令重新读取了真实签名归属，确认 Owner 为 `209530905.agentid.cn`，并完成现有 Owner 名录同步；没有重新注册身份，也没有发送新的归属请求。脚本退出码为 0，结果保存在 `.246` 隔离数据目录。正式 daemon 26107 监听进程在测试前后未重启。

ABWeb `1.0.18` 候选也在同一主机的正式 `/abweb/` 路由做了临时静态验收：HTML、CSS 均返回 200，版本管理和信任设置单行工具栏均出现；随后恢复原文件散列，daemon PID `12060` 和健康状态 `ok` 保持不变。
