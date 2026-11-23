// 本次远端验收仅允许后台、AUN 和千问，保留其它插件的停止状态。
if (/[\\/]cli\.js$/.test(process.argv[1] || '')) {
  const { join } = require('node:path');
  const { PluginManager } = require(join(process.env.MAB_PACKAGE_ROOT, 'dist/src-ts/plugin-manager.js'));
  const allowed = new Set(['abweb', 'aun', 'qwenwork']);
  const discover = PluginManager.prototype.discover;
  const start = PluginManager.prototype.start;
  PluginManager.prototype.discover = async function () {
    const result = await discover.call(this);
    // 在初始队列开始前设置停止状态，避免触发桌面队列的连带取消。
    for (const item of this.list()) if (!allowed.has(item.id)) await this.stop(item.id);
    return result;
  };
  PluginManager.prototype.start = async function (id, options = {}) {
    if (options.automatic && !allowed.has(id)) return;
    return start.call(this, id, options);
  };
}
