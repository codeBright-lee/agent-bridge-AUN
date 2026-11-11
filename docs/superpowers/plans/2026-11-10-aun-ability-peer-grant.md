# AUN 能力按 Peer 持续授权实施计划

**目标：** 在用户明确批准的范围内复用 12 小时或永久授权，减少连续能力调用的重复审批。

**方案：** 复用 AUN 操作账本、Owner 私聊命令和现有执行函数；不增加依赖，不变更 Ability 线协议。按当前会话内步骤执行，每一步先验证再继续。

- [x] 将 `feat/personal-assistant-extensions` 已提交功能合入 `main`，完整测试 1556 项中 1549 通过、7 项 Windows 专项跳过。
- [x] 在 `tests-ts/aun-ability-confirmation.test.ts` 补充 HTTP 与私聊持续授权的失败回归，先运行 `npm run build && node --test dist/tests-ts/aun-ability-confirmation.test.js` 确认新操作仍待审批。
- [x] 在 `src-ts/plugins/aun/ability-operation-store.ts` 保存并原子批准授权，覆盖限时到期、永久授权、重载、撤销及旧账本；在对应账本测试验证。
- [x] 修改 `src-ts/plugins/aun/ability-control.ts` 与 `index.ts`，接入 `12h` / `permanent`、固定清单“允许12小时” / “永久允许”、授权查询撤销、HTTP 模式及自动准入；复用 `decideAbilityOperation`，在 handler 开始前再查当前授权。
- [x] 更新 `docs/aun-ability-call-flow.md` 与 AUN README；核对 registry、主线和 `.246` 版本，同步包清单、运行时清单和锁文件。
- [x] 运行专项、完整 `npm test`、`npm run build:packages`、AUN 预检、隔离安装加载和 `git diff --check`，通过后先提交 `main`。
- [x] 部署 `.246` 并用真实 Peer 验证批准一次后的连续调用、撤销后重新待审批，记录回包、实际包摘要和健康状态；保存验收并提交推送。未通过时停止后续部署或发布并记录原因。

验收记录：`docs/verification/2026-11-10-aun-peer-grant-real.md`。主实现提交 `71fb545`；另验证了实际目标 `dsh-linux.agentid.cn` 的限时与永久授权。

## 通知回复修正（用户截图反馈）

- [x] 读取本机 dsh-linux 日志，复现通知完整措辞被当作聊天，以及多项申请无法直接确认。
- [x] 增加失败回归，复用控制解析器识别完整措辞，无清单时重新展示且不隐式授权。
- [x] 为桌面AI管理待审批默认TTL增加失败回归，将300秒提高到3600秒，不延长旧消息。
- [x] 本地完整测试、构建和两个候选包隔离加载后提交 main。专项126通过，全量1569项中1562通过、7项Windows专用跳过。
- [x] 在 .246 验证 AUN 与个人助理候选包；在 dsh-linux 实际入口发起只读审批和文字任务，核对 Owner 通知、审批、DSH 新会话及加密文字回包。记录误发控制文本触发 DSH 澄清框的根因，并只在该会话关闭误发问题；未重启桌面或 daemon。

补充验收：`docs/verification/2026-11-10-dsh-linux-ability-retry.md`。`dsh-linux` 的真实文字回包与审批证据、`.246` 包版本及摘要均记录于该文件；未发布 npm。
