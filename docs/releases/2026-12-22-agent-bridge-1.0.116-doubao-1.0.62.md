# Agent Bridge 1.0.116 与豆包 1.0.62

- 源码提交：`41528ae44321432eec62e3236ec742c625636147`
- npm：`agent-bridge-aun@1.0.116`、`agent-bridge-doubao@1.0.62`
- 后台完整性：`sha512-MEfR62rQlBpSUsOp9Ro35AMJjRccKfYu3lv0whtMsKvuMrzo396NmvQxmP+s6qFRL/54VjRaxR5Sv9hvBChymg==`
- 豆包完整性：`sha512-OiW1rz33AWY5ugEg0LLK3SXcpL6msxWgEBotYsKhaFhudayc9Wt6SIaacYDmQEujw6ut1nmsSnU7d/THhE4/w==`

## 验收

- 完整测试：3847 通过、0 失败、43 跳过。
- `.246`：自维护 Skill 两轮通过；常驻后台从测试版升级到 1.0.116，豆包升级到 1.0.62，重启和健康检查通过；配置、身份和其他插件版本未改变；独立升级回滚测试通过。
- registry tarball：两个包均完成隔离安装、版本/完整性及运行时加载验证。

## `.225` 上午错误

11:51 的失败请求 `task-ba480bec-9037-4a6f-aa4f-8a175df40497` 目标是远端 `doubao-1dt44y.agentid.cn`，归属 `bridge-9q2ag9.agentid.cn`，错误为 `LAYOUT_COMPATIBILITY_UNCONFIRMED`。此前同一远端在 11:50 返回了“创建豆包虚拟桌面”授权等待。`.225` 本地绑定的是 `doubao-p9khic.agentid.cn`，因此不能把该错误归因于 `.225` 本地插件；它属于同类布局/授权状态问题。

`.225` 升级脚本因发现其后台已是 1.0.116 而停止，未覆盖现有实例，也未重放业务请求；需在下一次维护窗口只升级/核对豆包插件 1.0.62。
