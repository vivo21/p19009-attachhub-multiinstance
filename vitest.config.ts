import { defineConfig } from "vitest/config";
import path from "node:path";

// 前端用例从根 workspace 解析 react/react-dom 单例，
// 避免 web/node_modules 里的第二份 React 造成 Invalid hook call 假红。
export default defineConfig({
  resolve: {
    alias: {
      react: path.resolve(__dirname, "node_modules/react"),
      "react-dom": path.resolve(__dirname, "node_modules/react-dom")
    }
  },
  esbuild: {
    jsx: "automatic"
  },
  test: {
    include: ["verifier/*.test.ts", "verifier/*.test.tsx"],
    globalSetup: ["verifier/global-setup.mts"],
    // 每个文件自行拉起独立的双实例与反代；文件间串行，
    // 避免同一判分库上的探针对象互相干扰、端口竞争与共享存储目录扫描串扰。
    fileParallelism: false,
    testTimeout: 120000,
    hookTimeout: 300000,
    pool: "threads"
  }
});
