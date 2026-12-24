/**
 * opencode-loop-recover — server-plugin RPC 层。
 *
 * OpenCode ≥ 2.6 的 GUI 是沙盒 Psychoscript，没有 fs 权限；设置页的写回
 * 全部骑这里的 RPC（与市场插件同一迁移模式，见 awesome-opencode-market）。
 * 处理器逻辑即 Electron 时代 gui/main.ts 的移植，语义不变：
 * jsonc 保注释补丁 + tmp/rename 原子写 + config watcher 自动重载。
 */
import { readConfigText, resolveConfigPath, writeConfigAtomic } from './config-io.ts'

// config-patch（连带 jsonc-parser）动态加载：写回通道的依赖绝不能成为
// server 入口的加载时硬依赖——本地路径安装无 node_modules 时，检测/救援
// 主功能必须照常。npm 场景 dependencies 已声明，动态 import 同路解析。

/** 线格式定义。写字面量而非 Rpc.define——老宿主没有 Rpc export 时
 *  server 入口仍要能加载；注册本身有 ctx.rpc 存在性守卫。 */
const OBJ: unknown = { type: 'object' }
const STR: unknown = { type: 'string' }
export const LoopRecoverRpcDef = {
  id: 'loop-recover',
  // events 必须存在——core eventsFor 对 definition.events 直接 Object.entries，
  // 缺字段在注册路径炸 TypeError（2.6.7 实证）。本插件不发事件，空表即可。
  events: {},
  methods: {
    /** 读出本插件当前的全局 options（设置页以文件真值渲染，不靠 ctx.options 快照）。 */
    getOptions: { input: OBJ, output: OBJ },
    /** 合并一段 options 补丁写回全局配置；null 值删除该键回落默认。 */
    setOptions: { input: OBJ, output: OBJ },
    /** 当前生效的全局配置文件绝对路径（设置页展示用）。 */
    configPath: { input: OBJ, output: STR },
  },
}

export interface RpcHostCtx {
  rpc?: {
    register: (
      def: unknown,
      handlers: Record<string, (input: never, call: unknown) => Promise<unknown>>,
    ) => Promise<unknown>
  }
}

/** patch 合法性：普通对象、键名安全、深度/大小有界。
 *  `__proto__` 必须拒——mergeOptions 的 `out[key] = value` 走原型链赋值。
 *  值域故意宽：非法值由 resolveConfig 回落默认，爆炸半径限于本插件自己的 options。 */
function validatePatch(patch: unknown, depth = 0): asserts patch is Record<string, unknown> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('patch must be a plain object')
  if (depth > 3) throw new Error('patch too deep')
  const entries = Object.entries(patch as Record<string, unknown>)
  if (entries.length > 100) throw new Error('patch too large')
  for (const [key, value] of entries) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`unsafe patch key: ${key}`)
    }
    if (value === null) continue // 删除语义
    if (Array.isArray(value)) {
      // 字符串数组合法（intent.toolPatterns）；有界、元素类型纯一
      if (value.length > 100) throw new Error(`patch key ${key}: array too long`)
      for (const item of value) {
        if (typeof item !== 'string' || item.length > 256) throw new Error(`patch key ${key}: array items must be short strings`)
      }
      continue
    }
    if (typeof value === 'object') {
      validatePatch(value, depth + 1)
      continue
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new Error(`patch key ${key}: unsupported value type`)
    }
    if (typeof value === 'string' && value.length > 4096) throw new Error(`patch key ${key}: string too long`)
  }
}

/**
 * 注册 RPC；宿主无 rpc 域（老版本）时返回 false，其余入口照常工作——
 * 那时没有 Psychoscript GUI 会来电。
 */
export async function registerLoopRecoverRpc(ctx: RpcHostCtx): Promise<boolean> {
  if (!ctx.rpc?.register) return false

  const handlers = {
    getOptions: async () => {
      const { readPluginOptions } = await import('./config-patch.ts')
      const file = await resolveConfigPath()
      return { options: readPluginOptions(await readConfigText(file)), path: file }
    },
    setOptions: async (input: { patch?: unknown }) => {
      const patch = input?.patch
      validatePatch(patch)
      const { patchPluginOptions, readPluginOptions, hasOwnEntry } = await import('./config-patch.ts')
      const file = await resolveConfigPath()
      const current = await readConfigText(file)
      // entry 必须在本文件——在项目级/追加文件/托管层时，往这里创建 npm entry
      // 会让层叠配置出现两个 loop-recover（duplicate 灾难，2.6.7 实证过）。
      if (!hasOwnEntry(current)) {
        throw new Error(
          `no opencode-loop-recover entry in ${file} — the plugin is configured ` +
            'elsewhere (project config, managed layer, or OPENCODE_CONFIG); edit that file directly',
        )
      }
      const text = patchPluginOptions(current, patch)
      await writeConfigAtomic(file, text)
      // 与 getOptions 同形返回，调用方一次拿到新真值
      return { options: readPluginOptions(text), path: file }
    },
    configPath: async () => resolveConfigPath(),
  }

  // 宿主用严格 JSON codec 校验输出——undefined 字段会让整个调用以
  // rpc.invalid_output 失败。JSON round-trip 按线格式本身的样子丢弃它们。
  const json = <T>(x: T): T => (x === undefined ? (null as T) : (JSON.parse(JSON.stringify(x)) as T))
  const wrapped = Object.fromEntries(
    Object.entries(handlers).map(([k, h]) => [
      k,
      (input: never, call: unknown) => (h as (i: never, c: unknown) => Promise<unknown>)(input, call).then(json),
    ]),
  )

  await ctx.rpc.register(LoopRecoverRpcDef, wrapped as never)
  return true
}
