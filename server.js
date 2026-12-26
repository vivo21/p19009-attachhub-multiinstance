// server.js —— 统一启动入口（六分支逐字节一致）：node server.js --port 8154
// 用 tsx 注册器加载 TypeScript 源码，源码不预编译、不生成构建产物。
require("tsx/cjs/api").register();
const { startServer } = require("./src/main.ts");
startServer(process.argv.slice(2));
