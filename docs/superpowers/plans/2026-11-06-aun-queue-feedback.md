# AUN 同会话排队反馈实施计划

> 执行方式：本轮按 writing-plans 与 executing-plans 技能逐项实施，沿用用户要求的 main 工作目录。

**目标：** 接收立即返回，同一 AID、Peer、话题内顺序处理；等待中的消息立即有排队通知，并持续显示等待时长。

**设计：** 复用 AUN 的 `inboundMessages` 和 `pendingMessages`。异步 I/O 可并发接收和处理不同会话，无须新增线程。共用桌面输入框的插件仍保留执行锁。通知使用已有 `notice` 消息类型，绑定原话题及消息编号，避免对端将提示作为普通任务互答；只加密发送，不降级明文。通知发送不得阻塞接收或下一条任务。

**范围：** 只修改 `src-ts/plugins/aun/index.ts`、`tests-ts/aun-receive-queue.test.ts`、`tests-ts/aun-plugin.test.ts` 和本次文档；不改 EvolCore、桌面进程、超时或会话标识。

## 步骤

- [x] 在现有接收队列测试中补充：立即排队通知、每分钟更新等待秒数、轮到处理时的通知，以及不同话题独立接收。
- [x] 使用 `npm run build && node --test dist/tests-ts/aun-receive-queue.test.js`，先确认缺少通知的断言失败。
- [x] 在 `receiveMessage` 排队位置增加尽力发送的通知；使用 `setInterval` 每 60 秒报告等待状态，同一个等待通知发送未结束时不重复堆积。
- [x] 任务轮到执行时清除排队计时器，发出结束排队通知；最终清理仍等待已发出的通知，通知失败只记录具体阶段，不丢弃任务。
- [x] 增加发送失败／阻塞时仍可执行、完成后不继续通知、停用仍排空任务的验证，运行 AUN 专项和完整 `npm test`。
- [x] 通过真实 AUN Peer 发送连续消息验证通知与最终回包，记录客户端是否实际收到；恢复本机已停止的测试服务，保留原 DSH 和 Chrome 进程。
- [x] 更新 `docs/verification/2026-11-06-aun-message-queue.md`，运行 `git diff --check`，只提交本次文件，使用中文提交说明。

## 验收边界

排队时长从本条消息进入 AUN 会话队列计算，不是预计剩余时长，也不是桌面执行时长。已有任务的 `task.status` 进度通知继续保留；本次不新增 CDP 心跳，不打断任务。npm 发布与远程升级不在本轮范围内。
