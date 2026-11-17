# 按管家 AID 绑定与 mab CLI 验证

本轮把绑定页面的桥别名输入改为必填“上级管家 AID”，并为 `mab aun pair create` 增加必填 `--caller`。新邀请保存 `expectedCallerAid`，仅允许相同认证发送者申请；实际收到申请后才填写 `callerAid`。填写或生成邀请不会授予调用权限。

实现源码：`458ad9fae0c27f71f0b6054e5b30d82cfbedc0c0`。真机脚本诊断补充：`3356936`。候选 AUN `1.0.72` 高于 npm `1.0.70` 及主线、测试机部署前 `1.0.71`；本轮未发布 npm，也未升级其它主机。

## 本地验证

- 新增回归先失败再通过；账本/协议/页面专项 84 项通过，覆盖目标限制、错误普通来源不消耗邀请、重启保留、旧账本兼容、CLI 参数与网页目标/认证身份区分。
- 完整 `npm test` 共 2084 项：2076 通过，0 失败，8 项 Windows 专项在 Linux 上跳过。
- `npm run build:packages`、AUN 发布预检、`npm pack --dry-run` 文件清单、实际打包、隔离安装及入口加载通过；43 个包文件在安装后逐一 SHA-256 核对一致；`git diff --check` 通过。
- 首轮完整回归发现独立插件清单版本未同步，补齐 `packages/aun/plugin.json` 后重新运行完整测试通过。没有跳过失败项。
- 独立只读代码审查通过，改动均在 AUN 插件及其测试/包清单/文档范围，没有修改 EvolCore、ACP-APP、manager 或共享核心。

## `.246` 真机、CLI 与浏览器验证

独立候选使用本轮提交构建的 AUN `1.0.72` 和线上只读复制的核心、manager、WorkBuddy、DSH 包。先安装到独立目录，再用全新 state 及独立 SDK slot 验证，不修改在线身份关联。真实上级身份为 `209530905.agentid.cn`，隔离 Bridge 为 `sdk31-246-100932.agentid.cn`。

- 新邀请记录目标 AID，创建时 `callerAid` 仍为空；指定身份通过真实加密 AUN 申请后得到 `pending`，本机已配对管理会话确认后得到 `bound`；缺少管理会话的确认返回 403。
- WorkBuddy、DSH 均完成真实桌面任务；AUN 重载后再调用 WorkBuddy，隔离 daemon 退出并更换 PID 后再调用 DSH，四次均收到本轮无害校验串，manager 和目标桌面入口各增加一次。
- 重载及进程重启后回读的 `expectedCallerAid` 保持不变；撤销后返回 `revoked`，后续新任务未进入 manager 或桌面。桌面原会话已恢复，在线后台保持健康。

| 阶段 | 桌面 | 耗时 |
| --- | --- | --- |
| 首次授权 | WorkBuddy | 12750 ms |
| 首次授权 | DSH | 5239 ms |
| AUN 重载后 | WorkBuddy | 11017 ms |
| 隔离 daemon 重启后 | DSH | 4904 ms |

首轮真机在第一次 WorkBuddy 结果后，下一步桌面空闲预检出现 `true !== false`，立即撤销本轮测试授权并恢复原会话，没有继续部署。之后只读检查两桌面均已空闲；为原有脚本补充具体桌面/条件的错误提示后，用全新 state 重跑上述全部步骤通过。首次瞬时预检失败未再次复现，未据此修改产品的忙碌判断或绕过检查。

线上在北京时间 12:30:45 完成 AUN `1.0.71 → 1.0.72` 升级，只替换 AUN 包；43 个已安装文件与候选 SHA-256 一致，原账本及 manager 配置哈希未变，AUN 为 `ready`，daemon 为 `ok`。包备份位于 `C:\Users\molian\mab-caller-binding-20261117-458ad9f\backup\npm\agent-bridge-aun`。回退前须核对账本：旧版本不识别新记录的 `expectedCallerAid`，不得为回退直接覆盖已有用户绑定状态。

实际运行 `.246` 的核心 CLI，验证帮助含 `--caller`、缺失该参数失败、创建材料指定目标身份、`list` 回读正确；使用有效管理会话通过 CLI 拒绝测试邀请。

经已有 SSH 隧道使用真实 Chrome `155.0.8059.84` 验证 `.246` 页面：配对登录、必填 AID 取代别名、空值中文错误、指定目标邀请生成、二维码渲染、实际下载的 `SKILL.md` 含目标 AID 和身份核对、认证身份仍显示“尚未认证”、在管理页拒绝测试邀请，8 项检查通过。浏览器脚本先前仅等待 DOM 和处理器就绪，未等待 manager 身份加载，误触发了尚未选中身份的预检；增加等待真实身份列表后通过，产品代码未因此改动。临时浏览器目录清理曾遇到 Chrome 退出期间的目录占用，增加清理重试后已删除临时 profile 和技能下载。

北京时间 12:34:20 最终只读复核：线上 AUN `1.0.72`、包文件一致、daemon `ok`、manager 配置未变；CLI 和浏览器两张测试邀请均为 `rejected`，未产生认证申请或调用授权。完整证据见 [JSON](2026-11-17-bridge-binding-caller-aid.json)。

## 使用方式与未验收边界

在 `.246` 刷新 `http://127.0.0.1:26107/abweb`，于 manager 插件行点击“绑定管家”；选择 `bridge246.agentid.cn`，填写上级管家 Agent 自身 AID，生成并下载临时 `SKILL.md` 交给该 Agent 执行，收到申请后在本机确认。

```sh
mab aun pair create --self bridge246.agentid.cn --caller <上级管家AID> --json
```

`--self` 是本机 Bridge，`--caller` 是管家；CLI 返回 `data.temporarySkill` 和具体 `data.command`。批准后管家继续按引导保存三文件长期技能并验证新会话发现。

没有调用或伪造上级 Agent 的原生持久技能导入，也没有发送 `/bridge ready`；因此跨会话技能保存/发现仍需在目标管家真实环境验收。未发布 npm，未创建正式发布标签。
