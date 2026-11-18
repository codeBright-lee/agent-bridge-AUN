# Bridge 多管家绑定与表格布局验收

多管家源码提交 `65de402fff8db7d883a62214d0d64dca2df27779`；最终表格源码提交 `4ff20eb`，完整 SHA 及三文件哈希见同名 JSON。npm 发布按用户要求保持暂停。

当前 Bridge 的所有有效上级管家在表格中逐行显示完整 AID、已绑定状态及独立解绑操作。“绑定新的管家”输入表单位于表格下方，已有绑定仍可新增其它管家；重复目标拒绝生成新邀请，不显示历史。

本地先观察新增行为测试失败，再验证通过。多管家逻辑完整 npm test：2097 项，2088 通过、9 项 Windows 平台跳过、0 失败。最终表格构建 npm run build:packages、页面与绑定协议等专项 123 项及 git diff --check 通过。两个认证 Peer 的协议回归证明白名单累积、解绑一条后另一条仍可调用。

.246 使用原 mab 计划任务恢复原后台。备份并替换已提交源码对应的 AUN index.html、app.js、style.css，分别核对远端文件和 HTTP SHA256 一致，健康为 ok。未升级 npm 包版本：AUN 1.0.73、ABWeb 1.0.26、manager 1.0.3，三者均 ready。

真实浏览器只读验收：当前管理身份为 bridge246-verify-1116-v2.agentid.cn；表格显示 devproj.agentid.cn、已绑定和解绑按钮，下方保留绑定新的管家。390 像素窄屏页面宽度与内容宽度均为 390，无横向溢出；桌面及窄屏表单均位于表格下方。

验收后 manager.allowedPeers 仍为 lihui7.agentid.cn、devproj.agentid.cn，AUN 管理身份关联仍指向 manager。未额外创建、撤销或解绑用户真实绑定，未修改 EvolCore 或 ACP-APP；本轮后端协议未改，未重新执行 WorkBuddy 任务或调用端技能安装。

远端静态文件备份：C:/Users/molian/mab-multiple-stewards-20261118/backup。完整 npm 正式发布仍需按发布门槛对最终候选包重新验收。
