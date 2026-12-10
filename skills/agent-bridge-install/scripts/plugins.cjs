#!/usr/bin/env node
require("./node/plugin-packages.js").pluginPackagesMain().catch(error => {
  console.error(require("node:util").inspect(error, { depth: 6, colors: false }));
  process.exitCode = 1;
});
