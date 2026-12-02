# .239 AUN 升级后离线恢复

日期：2026-12-02（北京时间）。本轮为现场恢复，未修改插件或后台源代码，未发布 npm。

## 原因

15:46 发起 AUN 标准升级，15:51:26 旧 AUN 按 reload 正常卸载。新包已安装但后台停在共享 npm 提供者查询等待，AUN 处于 discovered、无实例，因此 codex-tunnel239.agentid.cn 显示离线。Codex Tunnel 本身仍 ready。

进一步只读核对显示 AUN 自己的提供者查询已经完成，阻塞项是 agent-bridge-doubao@1.0.55 的未完成 Promise；共享等待集合使 AUN 的启动也被拖住。证书缓存修复候选 .2 尚未激活，不能把此离线归因于该候选运行后的证书逻辑。

## 恢复与核验

先核对已安装 AUN .1 的入口、清单、配置及归属模块哈希与 .246 已验收产物一致，且当前 AUN 已通过既有提供者信任判定。通过临时本机 Node 诊断连接调用后台现有 startWithDependencies，仅启动无实例的 AUN，保留所有桌面插件实例。

16:56:30 确认 AUN ready；恢复前后 Codex Tunnel 对象严格相等，后台 PID 仍为 3241859。未重启 daemon、未重载 Codex Tunnel、未关闭或中断用户终端任务。恢复后关闭临时诊断监听，9229 不再监听。

实际运行：AUN 1.0.85-test.20261202.1、Codex Tunnel 1.0.9-test.20261201.2，均 ready；Codex 健康接口确认 existing-process 模式。

16:58 使用真实 devproj.agentid.cn 向 codex-tunnel239.agentid.cn 发出加密 protocol/discover，16:58:29.906 收到认证加密 result，call_id 与 operation_id 匹配且 ok 为 true，确认真实 AUN 收发已恢复。此探测不创建或执行 Codex 任务，返回空能力列表不作为已发布能力的证据。

证据保存于 /tmp/aun-restore-239-20261202，同名 JSON 保存必要断言结果。

## 限制

本轮恢复在线，未修改共享升级器等待逻辑；原标准升级请求仍挂在提供者查询，新证书缓存包 .2 仅暂存，等待原升级完成。未进行新的耗时 Codex 对话验收，不把本次链路探测等同于所有模型任务已通过。
