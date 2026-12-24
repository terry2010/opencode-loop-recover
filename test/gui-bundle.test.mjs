/** Psychoscript GUI bundle + RPC 写回测试（opencode ≥ 2.6 时代）。
 *
 * 四层：
 *  1. Host.resolve 入口解析——./gui-experimental → gui/plugin.toml 识别为 psychoscript
 *  2. bundle 卫生——无 Symbol(、无 node: require、CJS 形态、外部引用只有 @opencode/*
 *  3. bundle 求值——mock 宿主模块评估，defineWindow 捕获 setup，mock ctx 驱动出
 *     AddSettingsPage 注册与 render 调用（真实跑渲染代码路径）
 *  4. RPC 写回——registerLoopRecoverRpc 的 setOptions/getOptions 对临时
 *     OPENCODE_CONFIG_DIR 真实写盘（保注释补丁+原子写）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Host } from '@opencode/plugin/host'
import { registerLoopRecoverRpc } from '../src/rpc.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const bundlePath = join(root, 'gui', 'init.js')

test('Host.resolve 识别 server + psychoscript gui 入口', () => {
  const entrypoints = Host.resolve({ directory: root })
  assert.ok(entrypoints.server?.endsWith('dist/server.js'), `server: ${entrypoints.server}`)
  assert.equal(entrypoints.gui?.format, 'psychoscript', `gui format: ${entrypoints.gui?.format ?? entrypoints.guiError}`)
  assert.ok(entrypoints.gui?.manifest?.endsWith('gui/plugin.toml'), `manifest: ${entrypoints.gui?.manifest}`)
})

test('bundle 卫生：无 Symbol(、无 node:、CJS、外部引用只有 @opencode/*', () => {
  assert.ok(existsSync(bundlePath), 'gui/init.js 不存在——先跑 npm run build')
  const code = readFileSync(bundlePath, 'utf8')
  assert.ok(!code.includes('Symbol('), 'Psychoscript 引擎只允许 4 个 well-known symbol')
  assert.ok(!/require\("node:/.test(code) && !/require\('node:/.test(code), 'node: 内置在沙盒不存在')
  const required = [...code.matchAll(/require\(["']([^"']+)["']\)/g)].map((m) => m[1])
  for (const id of new Set(required)) {
    assert.ok(id === '@opencode/plugin' || id === '@opencode/ui', `意外外部引用: ${id}`)
  }
})

/** 模拟宿主：评估 bundle，捕获 setup，驱动注册与渲染。 */
function evaluateBundle() {
  const definitions = { setup: null }
  const pluginStub = {
    defineWindow: (setup) => {
      definitions.setup = setup
      return { kind: 'window-plugin' }
    },
  }
  // ui.* 构造器全部返回可识别的 plain 节点
  const uiStub = new Proxy({}, {
    get: (target, prop) => {
      if (typeof prop === 'symbol') return undefined
      return (...args) => ({ __ui: String(prop), args })
    },
  })
  const moduleObj = { exports: {} }
  new Function('module', 'exports', 'require', readFileSync(bundlePath, 'utf8'))(
    moduleObj,
    moduleObj.exports,
    (id) => {
      if (id === '@opencode/plugin') return pluginStub
      if (id === '@opencode/ui') return uiStub
      throw new Error(`unexpected require: ${id}`)
    },
  )
  return definitions
}

function makeCtx() {
  const registered = { settingsPages: [] }
  const rpcCalls = []
  const editors = []
  const ctx = {
    CreateSignal: () => ({ Fire: () => {}, Version: () => 0 }),
    CreateEditor: (initial = '') => {
      let text = initial
      const editor = { Text: () => text, SetText: (s) => { text = s }, Version: () => 0 }
      editors.push(editor)
      return editor
    },
    GetService: (name) => {
      if (name === 'Server') {
        return {
          RpcAsync: async (rpcId, method, input) => {
            rpcCalls.push({ rpcId, method, input })
            if (method === 'getOptions') return { ok: true, json: { options: {}, path: '/tmp/x' } }
            return { ok: true, json: {} }
          },
        }
      }
      if (name === 'Toast') return { Error: () => {}, Success: () => {} }
      if (name === 'I18n') return { Locale: () => ({ tag: 'zh-CN' }) }
      throw new Error(`unexpected service: ${name}`)
    },
    AddSettingsPage: (spec) => { registered.settingsPages.push(spec); return {} },
    Disposing: { Connect: () => {} },
  }
  // task 是 bundle 读取的全局——注入
  globalThis.task = { spawn: (fn, ...args) => { void fn(...args) } }
  return { ctx, registered, rpcCalls, editors }
}

test('bundle 求值：setup 注册 AddSettingsPage，render 产生节点树', () => {
  const { setup } = evaluateBundle()
  assert.equal(typeof setup, 'function', 'defineWindow 未捕获到 setup')
  const { ctx, registered } = makeCtx()
  setup(ctx)
  assert.equal(registered.settingsPages.length, 1, 'AddSettingsPage 未注册')
  const spec = registered.settingsPages[0]
  assert.equal(spec.id, 'loop-recover')
  assert.equal(typeof spec.render, 'function')
  // 渲染真实跑一遍：loading 态（options 未就位）不应抛错
  const view = { Memo: (k, v, b) => b(), Handler: (cb) => cb }
  const node = spec.render(view, {})
  assert.ok(node && node.__ui, 'render 未产生 ui 节点')
})

test('RPC 写回：setOptions 保注释补丁 + getOptions 回路', async () => {
  let handlers
  const ok = await registerLoopRecoverRpc({
    rpc: {
      register: async (def, h) => {
        assert.equal(def.id, 'loop-recover')
        handlers = h
      },
    },
  })
  assert.equal(ok, true, 'rpc 注册未生效')
  assert.ok(handlers?.setOptions && handlers?.getOptions, 'handlers 缺失')

  const dir = mkdtempSync(join(tmpdir(), 'lr-cfg-'))
  const file = join(dir, 'opencode.json')
  writeFileSync(file, '{\n  // user comment\n  "plugins": ["opencode-loop-recover"]\n}\n')

  process.env.OPENCODE_CONFIG_DIR = dir
  try {
    const before = await handlers.getOptions({})
    assert.deepEqual(before.options ?? before, {})
    await handlers.setOptions({ patch: { mode: 'observe', thresholds: { minPeriod: 4 } } })
    const after = await handlers.getOptions({})
    const opts = after.options ?? after
    assert.equal(opts.mode, 'observe')
    assert.equal(opts.thresholds?.minPeriod, 4)
  } finally {
    delete process.env.OPENCODE_CONFIG_DIR
  }

  const text = readFileSync(file, 'utf8')
  assert.match(text, /user comment/, '注释应保留')
  assert.match(text, /"mode": "observe"/)
  assert.match(text, /"minPeriod": 4/)
})

test('RPC 输入验证：危险键与非法形状被拒', async () => {
  let handlers
  await registerLoopRecoverRpc({ rpc: { register: async (def, h) => { handlers = h } } })
  const dir = mkdtempSync(join(tmpdir(), 'lr-cfg-'))
  writeFileSync(join(dir, 'opencode.json'), '{ "plugins": ["opencode-loop-recover"] }\n')
  process.env.OPENCODE_CONFIG_DIR = dir
  try {
    // 字面量 __proto__ 是原型语法不产生自有键——真实攻击面是 JSON 线格式，按线格式构造
    await assert.rejects(() => handlers.setOptions({ patch: JSON.parse('{"__proto__":{"polluted":true}}') }), /unsafe patch key/)
    await assert.rejects(() => handlers.setOptions({ patch: 'string' }), /plain object/)
    await assert.rejects(() => handlers.setOptions({}), /plain object/)
  } finally {
    delete process.env.OPENCODE_CONFIG_DIR
  }
})
