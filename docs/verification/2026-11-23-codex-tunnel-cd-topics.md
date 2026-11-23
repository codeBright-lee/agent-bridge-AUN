# Codex 通道目录切换及多会话话题验证

日期：2026-11-23（北京时间）。源码提交：`e599009cabb28b819278de432ebf89b4f6019694`，位于 `main`。

## 代码与测试包

`codex-tunnel` 拦截 `/cd`，通过原生 `thread/settings/update` 修改同一线程后续任务的目录，并重新读取确认结果。目录列表复用 `agent/task/recent` 和 AUN 原生话题适配器，分页读取当前控制 socket 的全部加载线程；选择后只向指定线程投递。

| 包 | 测试版本 | tarball 完整性 |
| --- | --- | --- |
| agent-bridge-codex-tunnel | 1.0.0-test.20261123.1 | `sha512-NigO9BtUTq1wKqxKhJhjNetbBHW9Vjdxgk2qIgUVM4M07UN5cNqKAezo9c8xblaPoiRLmxCp1DwT7rl5K0g9Xw==` |
| agent-bridge-aun | 1.0.78-test.20261123.1 | `sha512-+hCFlEzBKFKkF3PIjYyPcbqzFXKVN8KmMMoEWLdGjXgNGVOxzNG7/V1bd95jBY8DbUxKWN5PehoYjYP9+D4pAQ==` |

两个测试包已隔离安装并加载。完整 `npm test` 包含构建及包生成：2365 项、2341 通过、24 项 Windows 专用测试跳过、0 失败。收尾重新运行 Codex 客户端、路由、打包及 AUN 原生话题专项：33 项全部通过。

## `.246` 真实目录切换

在桌面用户的临时计划任务中运行隔离测试包，连接既有 Codex 控制 socket，明确指定原 CMD PID `20100` 和线程 `01a1f86c-a48a-7443-a9bd-1004963f7952`。SSH 会话不能直接越过 socket 的桌面用户身份校验；测试没有修改或绕过该校验。

执行前确认线程空闲，依次调用插件的 `/cd`、切换到含中文和空格的临时目录、`/cd ..`、`/cd ~`、切回原目录。每一步均返回真实原生目录；结束时重新查询为 `C:\Users\molian`。新版目录能力也读到同一个原生线程。

测试没有发送模型提示词，没有创建或重启 Codex。结束后原 PID `20100` 保留；临时计划任务 `mab-codex-cd-probe-20261123` 和本轮远端隔离安装目录已删除。此次 `.246` 验证未替换在线 daemon 或在线 AUN 插件。

## `.239` 多线程及运行状态

连接本机真实 socket，插件实际读到 36 个已加载线程。使用新 AUN 包的 `AunNativeTopics.recent`，将每页大小设为 1，累计读取 36 页；结果与直接读取的完整目录逐项比较，数量及线程 ID 一致。测试只读取线程元数据，没有选择线程或发送提示词。

通过本机源码总包更新用户级 `mab` 安装并启动 systemd 用户服务。核对实际 API 状态：

| 组件 | 运行版本 | 状态 |
| --- | --- | --- |
| ABWeb | 1.0.29 | ready |
| AUN | 1.0.78-test.20261123.1 | ready |
| codex-tunnel | 1.0.0-test.20261123.1 | ready，existing-process |

ABWeb 本机地址：`http://127.0.0.1:26107/abweb/`。根据用户此前选择，未预设 `threadId` 或目录筛选，稍后由用户指定线程或从已关联身份的话题菜单选择。

## 验证边界

本轮完成真实原生目录切换、真实多线程读取及 AUN 适配器分页验证；尚未在网页或手机端以 Owner 身份实际点选 Codex 话题并对话，不能据此宣称客户端完整链路已验收。本轮未发布 npm，未修改参考工程 `cc-connect` 或 `ACP-APP` 的源码。

原始验收结果见同目录 `2026-11-23-codex-tunnel-cd-topics.json`。
