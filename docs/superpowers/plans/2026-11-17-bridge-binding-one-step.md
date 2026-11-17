# 管家一次执行绑定与解绑实施计划

> 执行方式：使用 subagent-driven-development 分工实现，逐项回归和审查。

目标：Bridge 本机指定管家 AID、生成邀请即作出该目标的授权决定；目标管家认证执行一次 SKILL 后自动完成准入与技能材料交付，无第二次人工批准。网页与 mab CLI 明确提供解绑，同一 AID 解绑后可创建新邀请重新测试。

架构：新邀请持久保存 `preauthorized: true`，连同现有 Bridge、Owner、关联和桌面范围快照构成授权决定。新邀请及申请24小时有效；旧10分钟记录不续期，限流窗口独立保持10分钟。创建是授权动作，要求已有有效管理登录；目标执行后不再批准。旧账本无该标记时继续走旧批准流程，不能自动提升权限。认证 bind 复用原批准事务与串行写入，完整保留身份、显式禁止、配置修订及来源回读校验。只在回读通过后返回 bound；管家本地技能登记单独报告，不能伪造成功。

技术：现有 TypeScript AUN 插件、Node test、插件网页及 mab 动态命令，不新增依赖，不改 EvolCore 或 ACP-APP。

## 任务 1：账本、协议和命令

- [x] 在 `tests-ts/aun-bridge-binding.test.ts`、`tests-ts/aun-bridge-protocol.test.ts` 先补失败回归：新邀请认证后直接 bound、旧邀请仍 pending、重复 bind 不重复写、身份或桌面范围变化不自动授权、失败不报成功、解绑后同 AID 新邀请可绑定且旧邀请不可复活。
- [x] 修改 `src-ts/plugins/aun/bridge-binding.ts` 的字段校验和创建逻辑，保存目标预授权标记；临时 SKILL 不再等待人工允许，不猜 confirm，不创建长时间轮询。
- [x] 修改 `src-ts/plugins/aun/index.ts`：抽取原批准事务供本机 approve 和认证 bind 复用；新增 `mab aun pair unbind <绑定ID或邀请ID> --json` 复用 revoke，保留旧命令。新回包提供完整中文下一步及技能材料，解绑通知说明停止旧技能调用。
- [x] 运行 `npm run build:packages` 后运行上述专项测试；验证通过再提交本轮代码。

## 任务 2：网页和操作说明

- [x] 更新 `src-ts/plugins/aun/public/index.html`、`app.js` 和 `tests-ts/aun-bridge-page.test.ts`：按钮明确“授权并生成邀请”，新邀请不出现“允许绑定”；已绑定显示“解绑”，撤销未完成邀请可取消；提示解绑后重新生成邀请。
- [x] 更新 `packages/aun/README.md` 和设计文档的一次执行、解绑、旧账本兼容及本地登记边界。保留既有独立手工授权，解绑不能宣称移除它。

## 任务 3：集成与 .246 验收

- [x] 查询 registry、main、测试机版本并选更高候选版本，同步包、清单、锁文件和运行时版本。
- [x] 更新 `tests-ts/aun-bridge-binding-246.cjs`，真实验证绑定→技能交付→桌面调用→解绑→旧绑定拒绝→同 AID 重新绑定，不操作 devproj 当前邀请使其成功。
- [x] 运行专项、完整 `npm test`、构建、包发布预检、pack 清单与隔离安装加载、`git diff --check`；独立审查；提交到 main 后才部署 .246。
- [x] 候选真机闭环通过后部署并核对版本、文件摘要与健康；验证真实 CLI 和网页入口。未通过必要检查则停止上线并记录证据。本轮不发布 npm。
- [x] 记录真实结果并提交、推送 main；为 devproj 留可重复测试入口，不直接批准其旧申请或修改外部工程私有状态。

本地验证：专项95/95；完整 `npm test` 2095项，其中2087通过、8项因Linux跳过Windows专项、0失败；构建、AUN打包预检和差异检查通过。另提供 `docs/bridge-steward-binding-validation.md`，供用户核对原生技能登记、新会话发现和桌面真实调用。真机结果在候选提交后记录。

`.246` 候选真实闭环、线上CLI与Chrome网页绑定/解绑全部通过，在线AUN为1.0.73；详见 `docs/verification/2026-11-17-bridge-binding-one-step.md`。devproj旧记录保持expired，新24小时邀请待其执行；管家原生持久登记/新会话发现留给用户按说明验收，未伪造就绪。
