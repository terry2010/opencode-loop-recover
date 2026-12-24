// 桌面端真实冒烟（Rune 时代）— 借自 awesome-opencode-market 同款。
// OpenCode ≥ 2.6 的 `--plugin-dir <dir> --plugin-index` 无头模式真实加载插件、
// 评估 init.js、列出注册的贡献。断言：
//   1. gui/init.js 存在且卫生（无 Symbol(、无 node:）
//   2. 宿主发现插件并到达 On（沙盒评估 + setup 无异常）
//   3. 无插件错误
// 用法: node test/e2e/desktop-smoke.mjs   （需要先跑过 npm run build）
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const GUI = fileURLToPath(new URL('../../gui', import.meta.url))
const APP = '/Applications/OpenCode.app/Contents/MacOS/OpenCode'
const results = []
const t = (name, ok, hint) => {
  results.push([name, ok])
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : hint ? ` — ${hint}` : ''}`)
}

let bundle = ''
try { bundle = readFileSync(`${GUI}/init.js`, 'utf8') } catch { /* missing */ }
t('gui/init.js exists (run npm run build first)', bundle.length > 1000, 'run: npm run build')
if (bundle) {
  t('bundle has no Symbol() calls', !bundle.includes('Symbol('),
    'a dependency uses Symbol-keyed code — it cannot run in Psychoscript')
  t('bundle has no node: builtins', !/require\(["']node:/.test(bundle),
    'node: import leaked into the bundle — the sandbox has no node builtins')
}

if (process.platform !== 'darwin') {
  console.log('· 跳过宿主加载实测（非 macOS，无 OpenCode.app）')
} else {
  const proc = spawn(APP, ['--plugin-dir', GUI, '--plugin-index'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  proc.stdout.on('data', d => { out += d })
  proc.stderr.on('data', d => { out += d })
  const deadline = Date.now() + 12_000
  await new Promise(res => {
    const tick = setInterval(() => {
      if (out.includes('loop-recover') || Date.now() > deadline) { clearInterval(tick); res() }
    }, 300)
  })
  proc.kill('SIGTERM')
  await new Promise(r => setTimeout(r, 400))
  if (!proc.killed) proc.kill('SIGKILL')

  const stateLine = out.split('\n').find(l => l.includes('plugin: loop-recover'))
  t('host discovers the plugin', !!stateLine, 'no `plugin: loop-recover` line in --plugin-index output')
  if (stateLine) {
    const errHint = out.split('\n').find(l => l.includes('error: loop-recover'))?.trim() ?? stateLine.trim()
    t('plugin reaches On (eval + setup clean)', stateLine.includes(', On)'), errHint)

  }
  // settings page 贡献行——print_index 是否列出 settings 面未知，打印出来人工核对
  const settingsLines = out.split('\n').filter(l => /settings|loop-recover/.test(l) && !l.includes('plugin: loop-recover'))
  if (settingsLines.length) console.log('  · settings-related lines:', settingsLines.map(l => l.trim()).slice(0, 4))
  const errLine = out.split('\n').find(l => l.includes('error: loop-recover') || /plugin loop-recover: (TypeError|ReferenceError)/.test(l))
  t('no plugin errors in host log', !errLine, errLine?.trim())
}

const failed = results.filter(([, ok]) => !ok)
console.log(failed.length ? `\n${failed.length} FAILED` : '\nALL PASS')
process.exit(failed.length ? 1 : 0)
