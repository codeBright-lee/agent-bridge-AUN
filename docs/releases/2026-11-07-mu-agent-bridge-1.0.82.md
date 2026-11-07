# mu-agent-bridge 1.0.82 发布记录

## 发布信息

- npm 包：`mu-agent-bridge`
- 新版本：`1.0.82`
- 上一正式版本：`1.0.79`
- 发布日期：2026-11-07
- 构建源码：`main` 提交 `30efb7edfe144b88153b98694ddbc85c84a9fc8e`
- 发布范围：总包；本次没有重复发布独立插件包

## 内置插件

| 插件 | 内置版本 |
| --- | --- |
| abweb | 1.0.21 |
| aun | 1.0.48 |
| chatgpt | 1.0.16 |
| doubao | 1.0.46 |
| dsh | 1.0.30 |
| dsh-chrome | 1.0.5 |
| feishu | 1.0.8 |
| qwenwork | 1.0.36 |
| workbuddy | 1.1.42 |
| zcode | 1.0.17 |
| codex-cli | 1.0.4 |
| claude-cli | 1.0.4 |
| personal-assistant（包名 `agent-bridge-pa`） | 1.0.15 |

## 验证结果

- `npm test`：1473 项，1467 通过，6 项 Windows 专用测试跳过，0 失败。
- `npm run build:packages`：通过。
- npm 11 发布预检：通过。
- 发布 tarball：416 个文件，完整性摘要：`sha512-TDbwzT2xHEs+K3VEJm6YEoKEl5UIrka0Fr/ysHlcHe9PZd5gHEVoTdngl1980mcNZLPuVMGCBUxh6oPwLwguXA==`。
- registry 核对：`latest` 指向 `1.0.82`，tarball 和完整性摘要与发布结果一致。
- registry 隔离安装：通过；13 个内置插件的包清单、插件清单、运行时清单和入口均验证通过。
- `.246` SSH 公钥访问本轮被拒绝，未对远程主机做修改或宣称远程升级成功。

## 追溯标签

- 附注标签：`mu-agent-bridge@1.0.82`
