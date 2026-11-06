# AUN Owner 通知确认设计

## 目标

让 Ability 的宿主委托 Owner 通过 AUN 加密通知直接回复“确认”完成验证。验证按每个 Provider AID 独立保存，AUN 插件普通重载和升级后仍然有效；只有 Provider 的 Owner 配置改变时才撤销旧验证。

## 边界

- 只修改本工程 `src-ts/plugins/aun/`、AUN 配置 schema 和对应回归测试。
- EvolCore 的 Ownership 归属和绑定流程不改变，`ownerVerified` 仍表示 ABWeb Ability 管理授权，不表示 AUN Ownership 共识。
- 现有 `/ability-owner <nonce>` 回复保留兼容解析，但新的 ABWeb 通知不再要求用户复制命令或令牌。

## 状态与持久化

`ability_owners` 继续保存每个 Provider AID 当前配置的 Owner AID。新增 `ability_owner_verifications`，保存已通过通知确认的 `{ Provider AID: Owner AID }` 映射。

- 启动时加载并校验映射；格式无效时拒绝启动，Owner 与当前配置不符时清除并持久保存。
- `ownerVerified` 要求当前配置的 `ability_owners[provider]` 与持久化验证映射相同，并且查询来自有效的 ABWeb 管理会话。
- 配置 Owner 改变时，清除该 Provider 的验证映射、旧内存证明和待确认操作；持久化完成后才发送新通知。
- 普通插件重载不清除映射；撤销或解绑仍按现有逻辑失效能力发布。

## 通知与确认流程

1. ABWeb 点击 Owner 验证，AUN 检查 Provider 已关联且 Owner AID 有效。
2. 如果当前 Owner 已持久验证，直接返回已验证，不重复发送通知。
3. 否则 AUN 通过已连接 Provider AID 向 Owner AID 发送加密通知，正文包含 Provider AID、用途和“请直接回复：确认”。通知不包含 nonce、令牌或私钥。
4. AUN 收到入站消息后，仅在以下条件同时满足时接受：
   - 消息由配置的 Owner AID 发来；
   - 消息为加密消息；
   - 正文严格等于“确认”，并且消息目标与加密信封目标均匹配 Provider AID。
5. 接受后写入 `ability_owner_verifications`，先持久化再向 Owner 回发加密成功通知；回执失败不回滚已保存结果。
6. 其它普通消息、未加密“确认”、非配置 Owner 或没有待确认通知的“确认”均不改变状态，并按现有普通消息流程处理或忽略。

## 会话和安全

持久化验证只证明配置的 Owner AID 对该 Provider 的控制权，不绕过 ABWeb 的配对管理会话、逐次 Ability 批准、Provider 状态检查或 `allow_from`。每次 Ability 发布和执行仍需有效管理会话及操作账本。

## 测试与验收

- OwnerProof 增加严格“确认”接受、加密和发送者校验测试。
- AUN 集成测试覆盖：通知正文、确认持久化、重载后仍为已验证、Owner 改变撤销、错误确认不改变状态、旧 nonce 兼容路径。
- UI 测试改为检查“请直接回复确认”的通知提示，不再要求复制命令。
- 运行 AUN 专项测试、完整测试、构建和 `git diff --check`；发布前再做指定真机闭环。
