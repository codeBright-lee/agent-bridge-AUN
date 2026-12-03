#!/usr/bin/env node
require("./node/npm-install.js").npmInstallMain(__dirname).catch(error => {
  console.error(require("node:util").inspect(error, { depth: 6, colors: false }));
  process.exitCode = 1;
});
