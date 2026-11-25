# Codex Tunnel 1.0.0 发布记录

首次正式发布 `agent-bridge-codex-tunnel@1.0.0`，源码为 `main` 提交 `e5f231564922ccd44bab8e4bf72d270f733ba943`。此前 npm 没有该包的正式版本，本机与 `.246` 原为 `1.0.0-test.20261124.9`；新版本高于所核对的主线、registry 与测试主机版本。四处包清单与运行时版本同步，独立插件没有锁文件。

## 发布物与验证

包内 17 个文件，压缩大小 35,611 字节。SHA256：`701aadd40c9032feb14854e3374eceeac25c7cfefcd88b19ae3b2652ca148b9f`。

npm integrity：`sha512-nTnY4qqchFHsN7T47DmSfgnRrgZIh3Dd62Td33HUbqfaFjK26/fo8iOZiIf3KN75YSulfg9Jj2f4bhAleEvung==`。

完整 `TMPDIR=/tmp npm test` 为 2512 项，2487 通过、25 项 Windows 专用测试跳过、0 失败。`build:packages`、Codex 发布预检、pack dry-run、隔离安装加载与 `git diff --check` 均通过。正式候选提交后先在 `.246` 验收，再发布同一 tarball。

npm `latest` 与指定版本均为 `1.0.0`，公开 registry integrity、shasum 与候选一致。全新目录从 registry 实际安装，入口加载成功，17 文件的排序摘要为 `8cd5f1b94dd8136dab0bcc6756bfa45192cb3065667434be7f5008196d78260f`，与候选逐文件一致。正式附注标签绑定上述实际构建提交。

## .246 真机闭环

真实测试 Peer `209530905.agentid.cn` 向 `sdk31-246-100932.agentid.cn` 发消息；隔离 AUN 上下文调用正式 Codex 插件和该机真实 Codex 服务，没有使用模拟后端，也没有代替 lihui7 签名发送。

两个明文新话题各自创建独立 Codex 线程并返回验收口令；交叉续聊与加密请求返回各自口令。两个话题 `/cd` 目录独立；默认主话题 `/goal` 返回 `MAIN_TOPIC_OK`，测试 Goal 已暂停。17 个原生线程中，AUN 菜单只返回本关系的两个话题。后台 PID `7916`、原配置和原有线程保留。此闭环不等同于 ACP-APP 人工界面验收。

发布后用户补充报告 Codex 原生终端的更新选择界面仍会等待输入；此前闭环验证了真实线程执行和 AUN 回包，没有断言每个终端均越过所有启动界面。该问题另行定位，不列入本版已经修复的内容。

## .239 实际安装

先将已在 `.246` 验证的 AUN 话题隔离测试包 `1.0.79-test.20261125.2` 热更新到本机，再经标准插件接口下载并安装 registry 的 Codex Tunnel `1.0.0`。两插件均为 `ready`，AUN 已连接。

核对在线包的 17 文件摘要与 registry 一致；原 Codex 进程、Codex 配置和绑定、AUN 配置摘要均保留，daemon PID 持续为 `236531`。旧插件回滚缓存已核验，没有重启后台或关闭用户已有终端。正式插件已由发布者 `m2lihui` 识别为可信，插件自动升级许可开启；后续核对本机全局策略仍为 `manual`，本轮保持原策略。

人工测试入口：`codex-tunnel239.agentid.cn`。ACP-APP 的话题显示和操作仍待用户验证；AUN 本轮只同步已验证测试包，未正式发布。

结构化结果见[发布记录 JSON](2026-11-25-codex-tunnel-1.0.0.json)。

随后用户报告的启动更新提示已由 [1.0.1](2026-11-25-codex-tunnel-1.0.1.md) 修复并完成两机安装；本机实际最新版本以该记录为准。
