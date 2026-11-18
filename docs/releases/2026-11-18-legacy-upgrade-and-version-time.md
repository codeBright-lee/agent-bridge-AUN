# 旧版本后台升级兼容与插件更新时间发布

源码提交：`540503832461fbe005ea7810bd65be30a69c6780`。通过同一源码发布 daemon `1.0.100`、旧 npm 包名过渡包 `mu-agent-bridge@1.0.100`、manager `1.0.5` 和 abweb `1.0.28`。旧包名过渡包让只查询 `mu-agent-bridge@latest` 的 `1.0.82` 后台获得兼容更新入口；manager 宿主下限调整为 `mu-agent-bridge >=1.0.82`。旧包名上一正式发布标签是 `1.0.86`，本次发布前 npm 的 `latest` 仍为 `1.0.82`。

| 包 | 前一正式版 | 新版本 | 文件数 | registry 完整性 |
| --- | --- | --- | ---: | --- |
| `mu-agent-daemon` | `1.0.95` | `1.0.100` | 541 | `sha512-LT5Uy0RBU8A8cDCDvSRISdZJZXZNGxfAJ8VlDkCaC6ys6izhFuFVOTOVbEGOCR7tXpNkSr20fKzCdypXJ9qZYw==` |
| `mu-agent-bridge` | `1.0.86` | `1.0.100` | 541 | `sha512-PPR9Dr/hfExyUogPA4EYbju5SvJJ8MRtTsaWrPM8YigMuREqv0WJ/nP7p+Hr3Hd/IsTdz1B92SToJXr/AjFBFg==` |
| `agent-bridge-manager` | `1.0.4` | `1.0.5` | 11 | `sha512-YM7R6D1xhpGrypdhrL/xShXqwBpBWRMgzcIBUlNJLO71oufhWc5ZWWWWsf+oViXjJ415rpAleNj5xWsYwsEnxg==` |
| `agent-bridge-abweb` | `1.0.27` | `1.0.28` | 12 | `sha512-nxKIml/Hwxp5aLpFm0au0HzPehIFHb0Yg9GJa5xdebABufVCl12DYRu9PUrBd4mxBrWES6id5xp2s8C5ZzZW8g==` |

## 验收

- `npm test`：2108 项，2097 通过、0 失败、11 项平台相关跳过；`npm run build:packages`、17 个包的发布预检和 `git diff --check` 通过。
- 四个 registry tarball 在隔离目录安装并加载，全部发布文件与冻结候选 SHA256 一致：daemon 和过渡包各 541 个文件、manager 11 个、abweb 12 个。
- `.246` Windows 隔离测试用实际 npm `mu-agent-bridge@1.0.82` 包验证旧更新器升级到过渡包、失败回滚、过渡包迁移到同版本 daemon、迁移失败回滚、被子进程占用工作目录时升级及回滚、重启和用户数据保留。在线 `.246` 升至 daemon `1.0.100`，健康状态正常、15 个插件；manager `1.0.5` 和 abweb `1.0.28` 就绪。devproj 通过 AUN 读取 manager 状态和桌面目录，并完成一次指定 WorkBuddy 的真实文本调用。
- `.246` 浏览器核对 abweb 版本管理列表：各 npm 包行显示最新版本对应的发布时间。
- `.225` 原后台 `mu-agent-bridge@1.0.82` 在 5 分钟检查中自动升级，依次经过 `mu-agent-bridge@1.0.100` 过渡包并迁移为 `mu-agent-daemon@1.0.100`；安装目录沿用旧包路径。健康恢复后自动发现并启动内置 manager `1.0.5`。abweb 也由原插件更新器升至 `1.0.28`。manager 标记为可信，宿主 `mu-agent-bridge >=1.0.82` 兼容检查通过，未手工安装插件。

`.225` 尚未配置 manager 的 `allowedPeers`，manager 健康状态为降级并拒绝所有调用。这是预期的 fail-closed 行为；升级不会自行授权任何 Peer。

附注标签 `mu-agent-daemon@1.0.100`、`mu-agent-bridge@1.0.100`、`agent-bridge-manager@1.0.5`、`agent-bridge-abweb@1.0.28` 均指向上述构建提交并已推送。
