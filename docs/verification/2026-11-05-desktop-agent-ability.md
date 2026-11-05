# 其余桌面 Agent 的 Ability 验证记录

日期：2026-11-05。工作分支：`main`，基于 `d419294`。范围：豆包、千问办公、DSH、DSH Chrome、ZCode、ChatGPT。

## 回归验证

新增测试先于实现运行：22 项中 9 项通过、13 项失败。失败点为 CLI 仅接受 WorkBuddy，以及缺少各插件生成注册入口。实现后相同专项 22 项全部通过。

专项覆盖：

- 各插件生成能力源码、默认禁用、实现并启用后编译加载及执行。
- 各插件实例实际装配其生成注册项。
- 不同插件可使用相同逻辑 path，清单与锁互不混用；错误清单拒绝写入。
- DSH Chrome 使用自身注册项，不混入 DSH 桌面扩展项。
- readiness 继续只返回状态，不泄露本机路径、端口或凭据。
- `mab --help` 与 `mab ability --help` 均展示通用插件参数。

## 完整检查

| 命令 | 结果 |
|---|---|
| `npm run build` | 通过 |
| `node --test dist/tests-ts/ability-command.test.js dist/tests-ts/agent-ability.test.js` | 22 通过，0 失败 |
| `npm test` | 1380 项，1375 通过，5 跳过，0 失败 |
| `npm run build:packages` | 通过 |
| 六个包的 `npm pack --dry-run` | 文件范围与编译入口检查通过 |
| 六个实际 tarball 的隔离安装及加载 | 全部通过 |
| `git diff --check` | 通过 |

跳过项均为既有 Windows 专项，在 Linux 环境不运行：桌面进程树清理、端口归属查询不可用、自定义安装目录识别、安装向导隔离旧后台、卸载停止后台。

## 包验证

六个插件实际打包后，统一安装到源码树外的独立目录，核对解析位置、运行时版本、readiness 和生成注册入口；再注入一个测试扩展项，确认插件构造时读取该注册表且 handler 可执行。未调用插件 `activate`，健康状态采用测试值，验证的是包依赖、契约和装配，不能据此宣称真实桌面或 Peer 通信成功。

逐包版本、SHA-512 完整性和执行结果见 [JSON 记录](2026-11-05-desktop-agent-ability-packages.json)。这些是当前源码的本地开发验证包，未发布 npm，后续正式发布须重新按工程门槛分配版本并验收。

## 验收边界

本轮未部署远程主机，未执行新增包的真实 Peer 发现、Owner 确认与回包闭环，也未调整任何远程桌面进程。AUN 发布和调用继续复用原有链路；正式交付前仍需指定主机真实验收。聊天、图片、视频等专用机器能力和公开 Skill 发布不在本次 WorkBuddy 机制扩展范围内。
