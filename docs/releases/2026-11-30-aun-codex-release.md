# AUN 1.0.82 与 Codex Tunnel 1.0.7 正式发布

本轮只发布两个插件，源码为 `main` 的 `4d0197519db79a74631114943f3cdb1598cea103`。

| 包 | 上一正式版 | 新版 | 文件数 |
| --- | --- | --- | --- |
| agent-bridge-aun | 1.0.81 | 1.0.82 | 53 |
| agent-bridge-codex-tunnel | 1.0.6 | 1.0.7 | 18 |

## 变更

- Codex Tunnel 支持 AUN 图片输入，经校验落盘后传入同一原生线程；图片不能误送成普通文字或与会话控制选择混用。
- 已实际使用的 Codex AUN 话题持续读取原生事件；从 Codex App 或终端发起的新输入、正文、工具开始及完成、交互问题继续回传原 AUN 话题，仍不转发思考过程。
- AUN 重载后从自己的话题映射恢复订阅；原 AUN 活动轮次沿原路径回传，避免重复；未使用目录投影、失效映射、删除话题及准入变化均受隔离校验。
- 未加载的历史线程等待用户恢复，不为监听事件打开旧终端；恢复后再订阅，避免旧话题在发送前被“线程未加载”错误挡住。
- 普通事件订阅兼容没有 Goal API 的线程，不能因存在事件缓存误判为 Goal 运行中；空闲长期订阅不计为执行任务，不阻挡升级。
- Codex 升级检查对历史 `systemError` 读取真实轮次，仅全部明确结束时继续检查队列和 Goal；运行中或未知状态仍暂缓升级，不按无输出时长认定完成。

本轮没有发布 Codex CLI 或宿主。正式包与此前 `.246` 已验证测试版 AUN `1.0.82-test.20261130.2`、Codex Tunnel `1.0.7-test.20261130.4` 逐文件核对，仅版本字段不同。相对上一发布标签及 npm 实际 tarball 的变化和文件摘要记录在同名 JSON。

## 验证

- 专项 242 项，241 通过、0 失败、1 项因 Windows 专用运行条件跳过。
- `TMPDIR=/tmp npm test` 共 2683 项，2657 通过、0 失败、26 项因 Linux 缺少 Windows 专用条件跳过。
- `npm run build:packages`、两个包的发布预检、`npm pack --dry-run`、实际打包、隔离安装加载、入口及配置 schema 核对、`git diff --check` 通过。
- 版本选择比较 npm 全部版本、主线及 `.141`、`.225`、`.239`、`.246` 已安装版本和本轮隔离测试版，两个正式版本均更高。
- `.246` 正式包隔离真实通信：`devproj.agentid.cn → sdk31-246-100932.agentid.cn`，同一原生线程完成 AUN 首轮、第二原生连接的终端侧续聊及工具调用、AUN 重载后终端续聊、AUN 再次续聊。四轮均明确完成，正文只回传一次，工具参数齐全，全部回包加密；未绑定线程没有串入。
- `.246` 实际加载的 71 个发布文件与正式验收副本完全一致。图片双轮真实识别与附件落盘验证、未加载历史线程等待及恢复的真实验收沿用同日测试记录，正式包只变版本。

## 发布结果

两包均发布到 npm `latest`。registry 中的版本与完整性、重新下载安装加载、71 个文件及关键订阅行为复测结果见同名 JSON。AUN 发布期间曾短暂出现元数据与 tarball 的 CDN 缓存延迟，未重复发布同一版本。

- AUN：`sha512-+hue8h83L1RATQScpEeI9mZMvhIxsJgORL9sO8q2fVgD5T8kC770taAdrPTJo3GqkuzuuaZ29ZwvAkGo6HII6g==`
- Codex Tunnel：`sha512-3zCemm/JxPQr6xTE2SPbJKSW8JZkOm8pHPchr5us4rrc+tDEtL9BTR82q7P+CinG+66IgKdUl9Pi5urXUfu0Tw==`

正式附注标签 `agent-bridge-aun@1.0.82`、`agent-bridge-codex-tunnel@1.0.7` 指向上述源码提交，并与 `main` 同步推送。

本轮未强制重载 `.239` 的插件或终端。未做 ACP-APP 界面人工验收；已绑定线程首次订阅只接收后续事件，断线期间旧消息可用 `/hs` 查看。
