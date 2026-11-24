# Claude 通道功能对齐实施计划

> 按用户已确认的全部对齐范围执行。使用 subagent-driven-development 拆分独立改动，主任务负责合并、AUN 路由与最终验收。

**目标：** 复用昨日 Claude 独立话题实现，补齐 Codex 新增且当前 Claude 通道可兑现的会话能力，对受协议限制的原生命令明确说明。

**架构：** 原生进程与会话读取仍留在 cc-tunnel，AUN 保留 Owner/来源/绑定校验与加密回执；不用新模型进程代替原终端。

**技术：** TypeScript、node:test、Claude Agent SDK 0.3.300、现有 Peer socket 和操作系统精确进程控制；不新增依赖。

- [x] 在独立 worktree 合入 `feature/cc-tunnel-session-channel`，解决 AUN 主线目录和来源映射冲突，保留主线包版本。
- [x] 运行原有专项测试建立基线：`npm run build && node --test dist/tests-ts/cc-tunnel-*.test.js dist/tests-ts/aun-native-*.test.js`。
- [x] 最近目录、cwd、历史倒序分页：先补重复活动/历史、时间相同/缺失、跨页、活动空会话及游标绑定回归，再修改 Claude 读取与目录能力。
- [x] 精确进程控制：先补空闲、忙碌、未知状态、实例变化、取消、退出后投递回归，再实现只控制选定进程的 status/exit。
- [x] AUN 命令：先补别名、明文 Owner、非 Owner、附件、旧代次、忙碌前状态/退出、加密失败不降级回归，再接入 Claude 能力；保留 Codex 行为。
- [x] 补充 README 和协议限制，检查包清单/锁文件一致，运行专项、完整测试、构建和 `git diff --check`。
- [x] 提交本轮源码，构建与预检候选包并隔离安装加载；不发布 npm。
- [x] 在 `.246` 独立目录部署已提交候选并执行真实闭环；记录验收结果并保留原有 Claude 进程。
