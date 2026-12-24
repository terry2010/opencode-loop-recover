/**
 * GUI bundle 构建：src/guiv2/main.ts → gui/init.js 单文件 CJS。
 *
 * Psychoscript 沙盒约束（awesome-opencode-market 实证过的硬规则）：
 * - 引擎只允许 4 个 well-known symbol——任何 Symbol() 调用的依赖整体活不了
 * - node: 内置模块不存在——server 逻辑绝不可泄进这个 bundle
 * - 宿主按 CommonJS 求值——format 必须 cjs
 * 只有 @opencode/* 保持 external（宿主提供）。
 */
import { build } from 'esbuild'

await build({
  bundle: true,
  external: ['@opencode/plugin', '@opencode/ui'],
  entryPoints: ['src/guiv2/main.ts'],
  outfile: 'gui/init.js',
  format: 'cjs',
  platform: 'browser',
  target: 'es2021',
  logLevel: 'warning',
})

console.log('gui/init.js written')
