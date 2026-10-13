# ChatGPT（Codex）插件

插件通过 SSH 本地转发和 CDP，向远程 Windows 上已登录的 ChatGPT 桌面端发送消息并读取回复。插件不会保存 ChatGPT 账号或密码。

## 远程桌面准备

在远程 Windows 的已登录桌面会话中，先正常退出 ChatGPT，再打开 PowerShell 执行以下命令：

```powershell
$package = Get-AppxPackage -Name OpenAI.CodexBeta
$executable = Join-Path $package.InstallLocation 'app\ChatGPT (Beta).exe'
Start-Process -FilePath $executable -ArgumentList '--remote-debugging-port=9230'
```

启动后在桌面端确认账号仍处于登录状态。CDP 端口由 SSH 隧道访问，不需要开放到局域网。

## 插件配置

在 Agent Bridge 的 `chatgpt` 插件配置中填写：

```json
{
  "sshHost": "192.168.31.151",
  "sshUser": "m2lih",
  "sshKeyPath": "/本机/SSH/私钥路径",
  "remoteCdpPort": 9230,
  "localCdpPort": 9230
}
```

插件启动时会建立 SSH 转发，并连接本机 `127.0.0.1:9230`。不配置 SSH 时，可直接连接本机已开启 CDP 的 ChatGPT 页面。
