# AUN Owner 通知确认验证记录

## 范围

本次改动将 Ability Owner 验证改为 AUN 加密通知加“确认”回复。验证结果按 Provider AID 持久保存，AUN 插件重载或升级后继续有效；Owner 配置变化时清除旧结果。旧 `/ability-owner <nonce>` 接收路径保留兼容。

## 本地验证

- `npm test`：`1395` 项通过，`5` 项跳过，`0` 项失败；命令包含 `npm run build:packages`。
- `git diff --check`：通过。
- OwnerProof、AUN 集成和 ABWeb UI 回归测试覆盖加密严格确认、错误发送者和目标拒绝、确认结果持久化、插件重载保留、Owner 变化撤销、旧 nonce 兼容以及界面提示。

## 包检查

隔离安装检查使用当前构建的 `agent-bridge-aun@1.0.46`：

- `npm pack --dry-run` 仅包含 README、配置 schema、清单、编译入口和预期运行资源。
- 临时目录安装成功，入口 `dist/src-ts/plugins/aun/index.js` 加载成功，清单 ID 为 `aun`。
- 配置 schema 接受有效的 `ability_owner_verifications` 映射，并拒绝无效 AID。
- tarball SHA-1：`5574db8fea4efbf2b781048b88b2a83a9f2345e4`。
- tarball integrity：`sha512-lKNH8arJ3ecoX1ulwD3WITi5ucfQMS1aDCkdNG0o87avKFOe79XSL/6uTixgTYOyEzduzFONtHU7s3U/ZPeSzw==`。

## 未执行项目

本次没有发布 npm，也没有部署或操作远程测试主机；因此尚未完成真实 AUN Owner 通知往返验收。发布前仍需按仓库规则在指定主机完成真实闭环，并在 registry 复核后创建正式发布标签。
