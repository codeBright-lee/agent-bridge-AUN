# DSH 桌面升级后桥接调用失败的排查与修复

## 环境与根因

目标主机为 `m2lih@100.98.44.120`，DSH 桌面版本为 `0.2.1-rc.3`，桥接插件为 `1.0.9`。daemon 和插件均为 ready，但实际调用 `/dsh/v1/chat/completions` 返回 `ACCOUNT_SIGN_IN_REQUIRED`。

读取安装包内官方 `dsh-headless/cordis.patch.yml` 确认，新版 headless 明确将 `credentials`、`authorization`、`deepseek-account` 设为禁用。旧桥接补丁只选择账号模型，没有恢复这些服务，因此无法复用桌面登录；这不是端口占用或可执行文件丢失。

## 修复

仓库的 `src-ts/headless-account.patch.yml` 显式恢复上述三个服务，保留原有模型与文件交付工具设置。

该主机桌面当前选择自定义 `evol-codex/glm-5.3-flash`，因此另外通过已有 `patchPath` 配置使用该主机状态目录内的 `dsh-desktop-model.patch.yml`：只复用桌面模型和模型提供者配置，不加载桌面 UI 插件，并启用本地凭据服务。凭据仍从用户原有 `.dsh/.credentials.yaml` 读取，未复制密钥或写入仓库。

仅重载 DSH 插件，未重启 daemon，未结束任何用户桌面进程。DSH 插件使用独立 headless 子进程处理任务，插件启动并不等同于打开桌面窗口。

## 验证

- 修改前实测返回 `ACCOUNT_SIGN_IN_REQUIRED`；仅复用模型、未启用凭据时返回 `MISSING_CREDENTIAL`。
- 启用服务后请求 `Reply exactly DSH_OK`，实际回复 `DSH_OK`。
- 再次调用插件 start 接口成功；发送“请计算17加25，只回复计算结果。”，实际回复 `42`。
- 插件健康检查为 `ready`。
- `npm run build:packages` 成功；DSH 相关 21 项测试通过。

本次未发布 npm，未验证外部 peer AID 全链路。远程自定义补丁是当前桌面模型配置的快照，后续更换桌面模型时需同步该补丁；本次没有新增自动同步功能。
