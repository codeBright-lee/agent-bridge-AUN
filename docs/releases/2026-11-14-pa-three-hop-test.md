# PA 三跳单图提速测试版发布

本次仅发布 npm `test`，未修改 `latest`。候选先在 `.246` 真机完成验收，再上传已验收的原 tarball；npm 返回 HTTP 202 异步处理，等待 registry 可见并核对完整性后才记录成功。

| 包 | 上一正式 latest | 本次 test | 构建源码 main 提交 |
| --- | --- | --- | --- |
| mu-agent-bridge | 1.0.82 | 1.0.86 | `b6c39eaf46d422374d5ad2628bb4df13ab2dbfd2` |
| agent-bridge-aun | 1.0.58 | 1.0.67-test.20261114.2 | `8294ddb5bf9ebf260647869bb01fe1fc28200ec2` |
| agent-bridge-pa | 1.0.21 | 1.0.33-test.20261114.1 | `b6c39eaf46d422374d5ad2628bb4df13ab2dbfd2` |

## 验收与完整性

- 相同单图任务经 devproj → PA246 → WorkBuddy：250169 ms → 95665 ms；加密图片及文字实际到达，AUN FS 下载核对 PNG 文件头、大小和 SHA256。
- `.246` 对应核心、AUN、PA 均 ready，运行文件与发布物分别逐项核对 509、41、23 个文件，全部一致；registry 隔离安装后再次逐项核对并加载。
- registry AUN 包再次下载原 PA 图片，哈希及大小一致，没有再生成图片。
- 核心真实升级、重启、健康及独立端口回滚路径通过；桌面主进程未重启。
- 本地专项 121 项通过；完整测试 1906 项，1899 通过、0 失败、7 项 Linux 下不适用的 Windows 专属用例跳过；构建、发布预检、dry-run、隔离加载和 diff 检查通过。

包完整性及标签证据：[registry 记录](../verification/2026-11-14-pa-three-hop-registry.json)。真机文件校验：[运行文件记录](../verification/2026-11-14-pa-three-hop-package-integrity.json)。详细耗时、根因及边界：[真机验收](../verification/2026-11-14-pa-three-hop-latency.md)。

- `mu-agent-bridge@1.0.86`：`sha512-Vx0eOCKE7pt0OjMb1u3BZjNdO2CR+GeatTpU2ixT+zYoSQj8NeRPlI4GsMxpC+JchVgBmzQaX6a2q4NScGkEmA==`。
- `agent-bridge-aun@1.0.67-test.20261114.2`：`sha512-9fEPTUKeVcKHD2ZUvuxPx8pr81W2XLvWzBqEfY/W09nZmCEDJxKTMpu/dZR2z6N1ejYIkcQuLeoBxIQI3YGr3g==`。
- `agent-bridge-pa@1.0.33-test.20261114.1`：`sha512-4xHZqCi6rnIpKq12y1QcrrpDKGpflF/QuzVUGxAbXvf2rXnXRjp3zQxi/kbXvQdYAM0XbtOlBIgvKI/L/GYxyA==`。

## 范围与限制

本轮只更新 `.246`，未操作 `.141`、`.225`。核心 1.0.86 原 tarball 包含首轮 AUN 测试版；`.246` 使用单独安装、已修复草稿回退的 AUN `1.0.67-test.20261114.2`。未将同一正式版本用于不同发布物。

仍保留必要的 30 秒设备发现窗口及 Owner 授权。单次性能结果不代表任意任务耗时承诺；千问身份不匹配、ZCode 现场和任意多轮交互不在本轮验收中。整个聚合 Goal 未宣布全部完成。
