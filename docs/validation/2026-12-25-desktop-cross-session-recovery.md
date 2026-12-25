# Windows 桌面跨会话恢复验收

本轮验证了提交 `408a22b34f7db4f48b36ddfd763c507c1428a469` 在 Windows Session 0 后台中恢复 DSH 和豆包桌面进程的能力。候选从该提交的干净归档构建，归档 SHA256 为 `c683d57833ecf1704b456eae9b72969d502cffd5d8002e47d86da9294de96c5d`，没有包含共享工作区里其他未提交内容。

## `.246` DSH

使用 [`windows-desktop-interactive-acceptance.cjs`](../../tests-ts/windows-desktop-interactive-acceptance.cjs) 在 Session 0 验收。测试前确认客户端空闲、没有草稿、附件或待确认交互；先在原用户目录启动无 CDP 参数的 DSH，再用占用端口的场景触发恢复。恢复后的唯一主进程位于原 Windows Session 2，CDP 和原生会话可用，并避开被占用端口。验收结束恢复原来的端口 9226 和完整启动参数。

```json
{
  "sourceCommit": "408a22b34f7db4f48b36ddfd763c507c1428a469",
  "ok": true,
  "callerSession": 0,
  "recoveredSession": 2,
  "ports": { "original": 9226, "blocked": 61514, "recovered": 61271 }
}
```

## `.141` 豆包

使用 [`windows-doubao-interactive-acceptance.cjs`](../../tests-ts/windows-doubao-interactive-acceptance.cjs) 在 Session 0 验收。先暂停在线豆包插件，在用户原目录启动无 CDP 参数的豆包，再加载提交内的独立豆包插件，并让旧宿主恢复接口替身在被调用时失败。新版插件没有调用旧宿主接口，最终在原 Windows Session 1 启动唯一带参数进程，保留原生页面并连通 CDP。验收后恢复端口 58496，在线豆包插件健康状态为 `ready`。

```json
{
  "sourceCommit": "408a22b34f7db4f48b36ddfd763c507c1428a469",
  "ok": true,
  "callerSession": 0,
  "recoveredSession": 1,
  "ports": { "original": 58496, "recovered": 52522 }
}
```

## 收尾故障原因

测试通过后，曾使用两台机器已安装的旧 helper 再次启动客户端。旧版 `desktop-launch.js` 的 `launchManagedAndWait` 直接调用普通 `spawn`，其 `desktop-runtime.js` 也没有交互任务启动器检查，因此从 Session 0 调用时不会切换到已登录的桌面会话。该旧 helper 不能作为跨会话启动器；这次收尾尝试结束了原客户端后没有恢复出可用桌面进程。随后改用已通过验收的候选交互启动器恢复 DSH 与豆包，两个进程分别在原来的 Session 2、Session 1，CDP 均已复核；豆包后台插件也已复核为 `ready`。候选文件仍保留，未删除。

随后使用 `main cdca6a0c` 中提交的两份验收脚本重新完成上述测试；本页 JSON 是这次重跑结果。远程脚本 SHA256 与该提交一致：DSH 为 `6e35e034137d339c73ad579b6c16fddc33103046f55f92c459556642840fd480`，豆包为 `d5fbbc2e53f515f479b335e4cf2803819785f500b9b3b4a5ffdf6a7742c6826d`。SSH 验收进程退出后的独立复查仍各有一个带原参数的主进程：DSH PID 20476、Session 2、端口 9226，豆包 PID 37552、Session 1、端口 58496；豆包在线插件 `ready`。没有将已安装的旧版 helper 当作本轮已部署正式修复。

## 本地验证

`npm run build:packages` 通过。完整测试使用 `TMPDIR=/tmp node --test --test-concurrency=4 dist/tests-ts/*.test.js`：4115 项，4064 通过、51 跳过、0 失败、0 取消。跳过项主要依赖 Windows、真实客户端或显式真机开关，两个上述 Windows 场景另以真实主机补验。

默认高并发 `npm test` 曾在 `cc-tunnel-running-sessions` 挂起，未计为通过；该文件独立运行是 26 项、25 通过、1 跳过。低并发完整结果日志为 `/tmp/ab-desktop-full-final4.log`，构建日志为 `/tmp/ab-desktop-build-final4.log`。独立桌面包携带启动工具的打包检查、专项回归及 `git diff --check` 均已通过。

原始测试日志、两轮真机 JSON 和构建日志已归档至 `/home/lihui/.agent-bridge/diagnostics/2026-12-25-desktop-cross-session/`。

本轮没有发送聊天测试消息，没有重启 daemon，也没有发布 npm。`.246` 没有 DSH 插件，故该项验证覆盖共享交互启动和真实 DSH CDP/原生会话；`.141` 覆盖独立豆包插件绕过旧宿主恢复接口。没有做 AUN peer 消息通信闭环。
