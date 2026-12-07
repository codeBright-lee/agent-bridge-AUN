# EvolCore 更新前不可用的只读排查

日期：2026-12-07，北京时间。用户反馈今天更新前 EvolCore 已经不能使用，要求顺便检查。本轮检查 .239 的运行状态、历史日志、Git 时间线及 systemd 配置；未修改 EvolCore 源码、配置或服务，未重启进程。

## 结论

旧后台在今天更新前已经因 Node.js 的 JavaScript 堆内存耗尽而退出。当前服务配置没有自动重启后台的能力，因而没有及时恢复。现有证据支持“更新前已不可用”，不能将这次中断归因于今天更新。

内存耗尽是已证实的直接退出原因；究竟是哪部分对象持续增长、是否属于内存泄漏，尚无堆快照等证据，不作进一步断言。

## 时间线与证据

| 时间 | 证据 |
| --- | --- |
| 12 月 4 日约 16:44:55 | 旧 stdout 文件最后写入时间为 `2026-12-04T16:44:55.488978+08:00`，文件末尾包含旧 PID `2723505` 的致命堆内存错误；错误本身没有绝对时间，故此时间为文件末次写入时间 |
| 12 月 7 日 10:54:57 | EvolCore Git reflog 记录 `pull --ff-only` 到 `09295f29`；代码拉取晚于上述崩溃 |
| 12 月 7 日 10:56:58 | 当前 `dist/index.js` 编译产物的修改时间 |
| 12 月 7 日 10:57:12–10:57:15 | `restart.log` 记录启动 PID `749960`，随后 ready；重启器明确跳过 npm 缓存升级，不能将此流程描述成 npm 自动更新 |
| 本轮约 11:29–11:31 | `ec status --format json` 为 running，IPC 可达、模型中继 healthy，abcode 和 devproj 均连接；主进程常驻内存约 600MB，当前 stdout 无致命内存错误 |

旧日志 `~/.evolcore/logs/stdout.log.2026-12-07T0257` 尾部：

```text
[2723505:0x459e2000] 768153340 ms: Mark-Compact 3965.9 (4138.9) -> 3951.9 (4140.6) MB ... allocation failure
[2723505:0x459e2000] 768154348 ms: Mark-Compact 3967.8 (4140.6) -> 3953.7 (4142.6) MB ... allocation failure
FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory
```

这表示 V8 堆接近约 4GB 的进程堆上限，反复垃圾回收仍无法释放足够空间；不能据此说整台主机的物理内存用尽。旧 stdout 同时保留更早的一次同类错误，本结论取文件末尾 PID `2723505` 对应的最后一次。

## 为何服务显示 active 却没有恢复

当前用户级 `/home/lihui/.config/systemd/user/evolcore.service` 的实际属性为：

```text
Type=oneshot
RemainAfterExit=yes
Restart=no
MainPID=0
ActiveState=active
SubState=exited
```

服务只执行一次 `ec start`，启动器结束后保留 active 状态，不持续跟踪实际后台存活。后台堆内存崩溃不会触发这个单元重新启动；不能只用 `systemctl is-active` 判断 EvolCore 后台健康。

当前后台、模型中继及 ECWeb 均有实际进程。用户随后要求重跑的 .246 巡检中，devproj 已真实完成五目标发包，其中四项收到正确验收码；这能证明当前通信及委托执行可用，不代表所有 EvolCore 功能均正常。

## 仍存在的独立告警

- `ownership task database recovery is unavailable`：归属任务数据库恢复不可用。旧 stdout 从 11 月 17 日起已有记录，当前新进程仍有同类告警。
- `invalid ACL identity status for devproj.agentid.cn: invalid`：devproj 读取 Owner 联系人目录时被存储 ACL 拒绝。旧 stdout 从 11 月 18 日起已有记录，当前联系人目录刷新仍按退避机制重试。

这两类不是今天才出现，且没有证据证明它们造成此次堆内存耗尽。当前 `ec status` 的总体 running 也不代表这些具体功能正常。

.246 千问此次巡检的 `auth.getLocalIdentityStatus` 超时发生在另一台主机的千问任务准备阶段，与本机 EvolCore 的进程堆内存退出应分别处理，见[巡检重跑记录](2026-12-07-desktop-inspection-rerun.md)。

## 边界与后续

本轮没有采集旧进程堆快照，无法定位内存增长的具体模块；没有修改内存上限、systemd 服务、AID 权限或外部工程，也没有新增对外测试消息。仅核验配置和日志，未进行崩溃或自动重启演练；不能将根因或自动恢复标记为已修复。

建议后续在 EvolCore 自身维护范围内排查长期堆增长，并让后台管理机制直接监控真实主进程。本工程继续遵守只读参考 EvolCore 的约束。

本机临时证据：`/tmp/evolcore-diagnosis-20261207/status.json`、`last-oom.txt`。本轮文档执行 `git diff --check` 后提交。
