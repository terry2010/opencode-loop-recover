/**
 * opencode-loop-recover — 全局配置文件补丁（纯函数，可离线单测）。
 *
 * GUI 设置页把插件 options 写回全局 opencode.json(c)：entry 从字符串形式
 * "opencode-loop-recover" 升级为 { package, options } 对象形式。
 * 用 jsonc-parser 的 modify/applyEdits 做保注释编辑（与 `opencode plugin add` 同款写法），
 * 写回后 opencode 的 config watcher 自动重载 server 与 GUI 插件，ctx.options 保持单一数据源。
 */
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser'

/** npm 包名；`plugin add` 写进配置的就是它。 */
export const PACKAGE_NAME = 'opencode-loop-recover'

/**
 * 一个 plugins entry 指向本包吗？
 * 匹配：裸包名、带版本包名（name@1.2.3）、file:// 或绝对路径（按目录 basename 匹配，覆盖本地开发）。
 */
export function isOwnSpec(spec: unknown): boolean {
  if (typeof spec !== 'string' || !spec || spec.startsWith('-')) return false
  if (spec === PACKAGE_NAME || spec.startsWith(`${PACKAGE_NAME}@`)) return true
  const file = spec.startsWith('file://') ? spec.slice('file://'.length) : spec
  const base = file.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop()
  return base === PACKAGE_NAME
}

function entrySpec(entry: unknown): unknown {
  if (typeof entry === 'string') return entry
  if (entry && typeof entry === 'object') return (entry as Record<string, unknown>).package
  return undefined
}

function entryOptions(entry: unknown): Record<string, unknown> {
  if (entry && typeof entry === 'object') {
    const options = (entry as Record<string, unknown>).options
    if (options && typeof options === 'object' && !Array.isArray(options)) {
      return options as Record<string, unknown>
    }
  }
  return {}
}

/**
 * 把 patch 合并进 options：嵌套对象（detectors/thresholds/intent）按一级浅合并；
 * 值为 null 的键表示"删除该项、回落默认"；清空后的空嵌套对象一并删除。
 */
export function mergeOptions(
  options: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...options }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete out[key]
      continue
    }
    const existing = out[key]
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      existing &&
      typeof existing === 'object' &&
      !Array.isArray(existing)
    ) {
      const nested = mergeOptions(existing as Record<string, unknown>, value as Record<string, unknown>)
      if (Object.keys(nested).length === 0) delete out[key]
      else out[key] = nested
      continue
    }
    out[key] = value
  }
  return out
}

/** 从配置文件文本读出本插件当前的 options；文档非法或没有本包 entry 时返回 {}。
 * 多条 matching entry 时合并全部 options（与写入侧折叠语义一致）。 */
export function readPluginOptions(text: string): Record<string, unknown> {
  const errors: ParseError[] = []
  const config: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || typeof config !== 'object' || config === null || Array.isArray(config)) return {}
  const plugins = (config as Record<string, unknown>).plugins
  if (!Array.isArray(plugins)) return {}
  let merged: Record<string, unknown> = {}
  for (const item of plugins) {
    if (isOwnSpec(entrySpec(item))) merged = mergeOptions(merged, entryOptions(item))
  }
  return merged
}

/**
 * 配置文件文本里是否存在本包 entry——rpc 写前的存在性守卫用。
 * entry 在层叠配置其他文件（项目级/托管层/追加文件）时全局文件里没有，
 * 那时往全局文件创建 npm entry 会制造 duplicate——必须拒绝而不是"帮倒忙"。
 */
export function hasOwnEntry(text: string): boolean {
  const errors: ParseError[] = []
  const config: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || typeof config !== 'object' || config === null || Array.isArray(config)) return false
  const plugins = (config as Record<string, unknown>).plugins
  if (!Array.isArray(plugins)) return false
  return plugins.some((entry) => isOwnSpec(entrySpec(entry)))
}

/**
 * 在配置文件文本上应用 options 补丁，返回新文本。
 * 找不到本包 entry 时追加 { package, options }；plugins 字段非法或文档不是对象时抛错。
 */
export function patchPluginOptions(text: string, patch: Record<string, unknown>): string {
  const errors: ParseError[] = []
  const config: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new Error('invalid config document')
  }
  const plugins = 'plugins' in config ? (config as Record<string, unknown>).plugins : undefined
  if (plugins !== undefined && !Array.isArray(plugins)) throw new Error('invalid plugins field')

  const list = (plugins ?? []) as readonly unknown[]

  // 关键：收集 ALL matching entries。旧版只用 findIndex 更新第一个，其余 stale
  // entry 仍以各自保留的旧 options（或默认设置）运行 → 多重实例重复检测、级联截断。
  // 修复：把所有 matching entry 折叠为一个对象 entry，合并它们的 options，
  // 并移除多余匹配项，保证本包只存在一个实例（且不再 stale）。
  const matched = list.filter((entry) => isOwnSpec(entrySpec(entry)))

  let next: readonly unknown[]
  if (matched.length === 0) {
    next = [...list, { package: PACKAGE_NAME, options: mergeOptions({}, patch) }]
  } else {
    const first = matched[0]
    const spec = entrySpec(first)
    // 走 mergeOptions 逐条折叠：嵌套对象（thresholds/detectors/intent）按层合并、
    // null 表示删除；浅 Object.assign 会整块覆盖并丢失前一条的嵌套键。
    let mergedExisting: Record<string, unknown> = {}
    for (const entry of matched) {
      mergedExisting = mergeOptions(mergedExisting, entryOptions(entry))
    }
    const options = mergeOptions(mergedExisting, patch)

    // package/options 之外的附加顶层字段也从所有 matching entry 汇合（后者覆盖同名）。
    const extras: Record<string, unknown> = {}
    for (const entry of matched) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const copy = { ...(entry as Record<string, unknown>) }
        delete copy.package
        delete copy.options
        Object.assign(extras, copy)
      }
    }
    const upgraded = typeof first === 'string'
      ? { ...extras, package: spec as string, options }
      : { ...(first as Record<string, unknown>), ...extras, options }

    // 按原始顺序重建：首个 matching entry 替换为 upgraded，其余 matching 项跳过，
    // 非本包 entry 原样保留在原始位置。这样既去重又保留其他 entry 的相对位置。
    const rebuilt: unknown[] = []
    let emittedOwn = false
    for (const entry of list) {
      if (isOwnSpec(entrySpec(entry))) {
        if (!emittedOwn) { rebuilt.push(upgraded); emittedOwn = true }
      } else {
        rebuilt.push(entry)
      }
    }
    next = rebuilt
  }

  const updated = applyEdits(
    text,
    modify(text, ['plugins'], [...next], { formattingOptions: { tabSize: 2, insertSpaces: true } }),
  )
  return updated.endsWith('\n') ? updated : `${updated}\n`
}
