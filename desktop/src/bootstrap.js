'use strict';

// SEA / esbuild 的统一入口。真正的逻辑在 main.js，便于单元测试直接 require。
const { run } = require('./main');

run().catch(error => {
  try { console.error(error && error.stack ? error.stack : error); } catch (e) {}
  process.exit(1);
});
