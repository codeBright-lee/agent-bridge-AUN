# AUNCore 1.0.114 发布与点246验收

`agent-bridge-auncore@1.0.114` 已发布到 npm `latest`，点246运行 FastAUN `0.5.59`。DSH 插件保持 `1.0.56`，发布前后各自完成一次真实 AUN、DSH 桌面和原会话回包验证。

- Kite 上游：`master_1.0.0 / 59301be4`（升级四 SDK 至 0.5.59 并完善运行状态能力），npm `@agentunion/fastaun@0.5.59`。
- 构建源码：`main / d9b2a4f98b7922d2bb2d0772f2afa437cb423d64`（升级 AUNCore 至 1.0.114 并同步 FastAUN 0.5.59）；上一个正式包 `1.0.113`，对应提交 `0243ac58d5fafaa190444d4f7c339678ad406c9b`。
- 与上一正式 tarball 比较：新增 1、改动 8、移除 0 个文件，含主线已有 AUN 群收件及名录改动。本轮只发布独立 AUN 插件；根工程依赖同步，未发布后台、DSH 或桌面程序。
- 归档 SHA256：`739a76bf43805cd4d72d741670da9618e9fc07a8d04f91c94b5ddc77b7ed5256`；registry shasum：`fd6285a59704931316291605975290a144a09985`；npm integrity：`sha512-sK54SioHTSRO/Pr4m5SSi5A0/NU79hcEqOxjpUUA/H77Wh5mlWdC7qWGJfctmjpBZvaSI1ifp/oqav2rd7OPag==`。
- FastAUN npm integrity：`sha512-chL/P2fB+bbuAq/zRd4yZiXTH45q8YRvELTfH/QURxk+JmvO/3vvhDcfa8M/HdiZDYCJNVE1GrU9Lpgv8ZfSmg==`。点246已安装的 64 个插件文件及 552 个 SDK 文件逐项核对；registry tarball 与同一真机候选逐字节一致。

## 验证

- AUN 专项 98 项通过。完整 `npm test`：4237 项，4185 通过、0 失败、52 跳过。跳过为 Windows 专用测试、既有飞书正文测试和无独立临时文件系统的跨盘验证。首轮隔离环境缺少 TMPDIR，随后 Chrome 临时 socket 路径过长；使用短临时目录后，两项并发时序用例单独复验通过，限制并发复跑完整测试通过。
- `npm run build:packages`、发布预检、`npm pack --dry-run`、配置 schema、入口与清单一致性、隔离安装加载及 `git diff --check` 已通过。
- 点246通过既有插件更新接口切换候选，后台健康、DSH CDP 为 9226、身份绑定保持。其他身份有 SDK 待机状态；WorkBuddy 用一次 `protocol/discover` 验证可收发并收到认证答复，没有调用模型；未逐一测试其余待机身份。

| 点246阶段 | 北京时间 | 原请求 | 实际回包 |
|---|---|---|---|
| 发布前候选 | 10:33:33–10:33:50 | `task-51c1dee0-4dd9-490f-8fe1-c1492f2eb1cd` | `AUN59-b1d04d1652 31`，一次完成回执 |
| 发布后同一归档 | 10:41:18–10:41:36 | `task-b6fea021-13b1-4a05-8698-040b92e0c309` | `AUN59-dcc07371f4 31`，一次完成回执 |

两次使用不同的新话题与请求。均核对了本机 DSH 入站执行和发起方认证回执；没有重发旧巡检消息。点246继续运行已验收的同一归档，未为切换来源重复重载。点193仅做发布前版本检查。
