# 插件发布记录

每次正式发布按日期保存中文说明和同名 JSON 证据。查看功能差异时先读发布说明；复核实现时使用说明中的前后版本标签；复核实际交付时使用 npm tarball 完整性和逐文件摘要。仅比较版本号或 Git 提交数量不能确认实际发布内容。

## 2026-11-20

[本轮插件差异、真机结果与 npm 发布记录](2026-11-20-插件差异发布.md)。

## 追溯方法

1. 每个已完成发布及 registry 验证的包，在实际构建源码的 main 提交创建附注标签 `包名@版本`。
2. 发布说明列出上一正式版本、新版本、用户可见变化、关键修复、兼容性要求、真机与本地验证、暂停发布的原因。
3. JSON 记录源码提交、registry 的 SHA512 完整性和包文件 SHA256，以区分“代码已合入”和“包已交付”。历史标签可能缺失时，以 npm 实际 tarball 为比较基准，不补造已验证结论。
4. 发布记录完成后，在 main 的文档提交创建日期标签；该标签定位发布记录，包标签定位构建源码，两者含义不同。

例如查看 WorkBuddy 本次源码差异：

```sh
git diff agent-bridge-workbuddy@1.1.47 agent-bridge-workbuddy@1.1.48 -- src-ts/plugins/workbuddy src-ts/plugins/desktop-launch.ts src-ts/plugins/desktop-runtime.ts packages/workbuddy
```

单包还可能携带共享模块；实际差异范围以发布 JSON 的文件列表为准。暂停或失败的包不得创建正式发布标签。
