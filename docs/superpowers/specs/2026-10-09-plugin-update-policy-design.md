# 插件更新策略设计

## 目标

为插件提供类似 Windows 更新的三种策略：自动下载并安装、自动下载但等待安装、仅检查并由用户手动下载安装。默认使用自动下载并安装。

## 设计

- 策略保存在状态目录 `update-policy.json`，字段为 `mode`：`auto-install`、`download-only`、`manual`。
- 后台定时检查继续使用现有的五分钟计时器。
- `auto-install` 检测到新版本后复用现有下载、校验、替换、重载和回滚流程。
- `download-only` 检测到新版本时下载到状态目录的缓存目录，不停止当前插件；ABWeb 显示“已下载，待安装”，用户点击安装后执行现有升级流程。
- `manual` 只检查版本，不下载；ABWeb 提供“下载”和“安装”操作。
- 下载包仍须校验 npm 包名、版本、插件 ID 和 manifest 版本。缓存失败写入统一日志，不影响当前插件运行。
- ABWeb 在版本管理区域提供策略下拉框、保存按钮和当前策略状态；策略变更立即持久化。

## 接口

- `GET /api/update-policy` 返回当前策略及缓存状态。
- `PATCH /api/update-policy` 保存策略。
- `POST /api/plugins/:id/download` 下载指定版本到缓存。
- 现有 `POST /api/plugins/:id/update` 继续负责安装，可优先使用已校验缓存。

## 默认与兼容

没有策略文件时使用 `auto-install`。现有环境变量和五分钟检查间隔保持不变，核心后台自身升级流程不受本功能影响。
