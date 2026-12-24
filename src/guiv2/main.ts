/**
 * opencode-loop-recover — Psychoscript GUI（opencode ≥ 2.6）。
 *
 * 纯视图层：渲染全走 ui.* 声明式节点；配置读写骑 server 插件的 RPC
 * （`loop-recover.getOptions/setOptions`，见 src/rpc.ts）——沙盒没有 fs
 * 权限。esbuild 打成 gui/init.js 单文件 CJS；宿主按 CommonJS 求值，
 * 本文件因此故意写 require/module.exports 风格。
 *
 * 真值流：挂载后 rpc getOptions 读文件真值渲染；控件变更先乐观改本地
 * 副本再 rpc setOptions 提交，失败 toast 并用响应里的新真值回滚。
 * 写盘触发宿主 config 重载——server 插件以新 options 重生。
 */

/* ui 构造器与宿主服务故意松散 typing——bundle 与宿主的契约由
 * opencode-plugin-spec 文档化，不是我们控制的类型 */
/* eslint-disable @typescript-eslint/no-explicit-any */
type Nd = any
type H = (...args: any[]) => any
type Ui = Record<string, (...args: any[]) => Nd>
const ui = require('@opencode/ui') as Ui

declare const task: {
  spawn: <A extends unknown[], R = unknown>(fn: (...args: A) => R, ...args: A) => unknown
}

interface Signal<T extends unknown[] = []> { Fire: (...args: T) => void; Version: () => number }
interface EditorT { Text: () => string; SetText: (s: string) => void; Version: () => number }
interface ViewT { Memo: (key: string, version: unknown, build: () => Nd) => Nd; Handler: (cb: H) => H }

import { en, zh } from './i18n.ts'
import { resolveConfig, DEFAULT_CONFIG, type Config } from '../config.ts'

type Options = Record<string, unknown>

// ── 控件补丁映射：控件 id → (值 → options 补丁) ─────────────────────
// patch 语义同 config-patch.ts：嵌套对象一级浅合并，null 删键回落默认。
// 注意 rescuePrompt/toolPatterns 空串 = null（留空恢复默认）。

const numPatch = (key: string) => (v: number): Options => ({ [key]: v })
const numPatchNested = (nest: string, key: string) => (v: number): Options => ({ [nest]: { [key]: v } })

const plugin = require('@opencode/plugin') as { defineWindow: (setup: (ctx: never) => void) => unknown }

module.exports = plugin.defineWindow((ctx: {
  CreateSignal: () => Signal
  CreateEditor: (initial?: string) => EditorT
  GetService: (name: string) => never
  AddSettingsPage: (spec: Record<string, unknown>) => unknown
  Disposing: { Connect: (fn: () => void) => void }
}) => {
  const changed = ctx.CreateSignal()
  const Server = ctx.GetService('Server') as never as {
    RpcAsync: (rpcId: string, method: string, input?: unknown, options?: { server?: string; timeout?: number }) =>
      Promise<{ ok: boolean; json?: unknown; error?: string }>
  }
  const Toast = ctx.GetService('Toast') as never as { Error: H; Success: H }
  const I18n = ctx.GetService('I18n') as never as { Locale: () => { tag: string } }

  const strings = (I18n.Locale()?.tag ?? '').toLowerCase().startsWith('zh') ? zh : en
  const t = (key: keyof typeof en): string => strings[key] ?? en[key] ?? key

  // ── 状态：options 为 null 表示真值还没读到（加载态）─────────────────
  const S: {
    options: Options | null
    path?: string
    error?: string
    cfg: Config
  } = { options: null, cfg: JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as Config }

  async function rpc<T = unknown>(method: string, input?: unknown): Promise<T> {
    const res = await Server.RpcAsync('loop-recover', method, input ?? {}, { server: 'local', timeout: 30 })
    if (!res.ok) throw new Error(res.error ?? `rpc ${method} failed`)
    const body = res.json as { result?: T } & T
    // 宿主包络形状宽容处理：{result} 或直接载荷
    return (body && typeof body === 'object' && 'result' in body ? body.result : body) as T
  }

  function applyTruth(truth: { options?: Options; path?: string }) {
    S.options = truth.options ?? {}
    S.path = truth.path
    S.cfg = resolveConfig(S.options)
    syncEditors()
    changed.Fire()
  }

  function loadTruth() {
    S.error = undefined
    task.spawn(async () => {
      try {
        applyTruth(await rpc<{ options?: Options; path?: string }>('getOptions'))
      } catch (cause) {
        S.error = String(cause instanceof Error ? cause.message : cause)
        changed.Fire()
      }
    })
  }

  /** 控件提交：乐观更新本地副本 → rpc 写盘 → 响应对账；失败 toast+回滚真值。 */
  function commit(patch: Options) {
    const optimistic = { ...(S.options ?? {}) }
    // 本地浅合并足够渲染——真值以响应为准
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete optimistic[k]
      else if (v && typeof v === 'object' && !Array.isArray(v)) {
        optimistic[k] = { ...(optimistic[k] as object), ...(v as object) }
      } else optimistic[k] = v
    }
    S.options = optimistic
    S.cfg = resolveConfig(optimistic)
    changed.Fire()
    task.spawn(async () => {
      try {
        applyTruth(await rpc<{ options?: Options; path?: string }>('setOptions', { patch }))
      } catch (cause) {
        Toast.Error(t('settings.saveFailed'), String(cause instanceof Error ? cause.message : cause))
        loadTruth() // 回滚到文件真值
      }
    })
  }

  // ── 文本编辑器集合：真值到达时同步（config 重载会重挂页面，这只是首绘）──
  const editors: Record<string, EditorT> = {}
  const ed = (key: string): EditorT => (editors[key] ??= ctx.CreateEditor(''))
  const TEXT_KEYS = ['debugLog', 'rescuePrompt', 'toolPatterns'] as const
  const NUM_KEYS = [
    'maxRescues', 'temperatureBump', 'bufferChars',
    'stallLimit', 'noveltyThreshold', 'similarityThreshold', 'historySize', 'maxQueryChars',
    'minPeriod', 'maxPeriod', 'periodRepeats', 'runMinChars',
    'ngramSize', 'ngramRepeats', 'ngramWindow', 'ngramStep',
    'anchorSize', 'anchorWindow', 'minDistinctChars', 'minSubstantiveRatio',
    'poolWindow', 'poolUnitMinChars', 'poolMinRepeats',
  ] as const

  /** 各字段当前值的字符串形态（编辑器同步与渲染共用）。 */
  function currentText(key: (typeof TEXT_KEYS)[number]): string {
    const cfg = S.cfg
    if (key === 'debugLog') return cfg.debugLog === false ? '' : cfg.debugLog
    if (key === 'rescuePrompt') return cfg.rescuePrompt ?? ''
    if (key === 'toolPatterns') return cfg.intent.toolPatterns.join(', ')
    return ''
  }
  function currentNum(key: (typeof NUM_KEYS)[number]): number {
    const c = S.cfg
    switch (key) {
      case 'maxRescues': return c.maxRescues
      case 'temperatureBump': return c.temperatureBump
      case 'bufferChars': return c.bufferChars
      case 'stallLimit': return c.intent.stallLimit
      case 'noveltyThreshold': return c.intent.noveltyThreshold
      case 'similarityThreshold': return c.intent.similarityThreshold
      case 'historySize': return c.intent.historySize
      case 'maxQueryChars': return c.intent.maxQueryChars
      default: return (c.detector as unknown as Record<string, number>)[key] ?? 0
    }
  }
  function syncEditors() {
    for (const key of TEXT_KEYS) ed(`t-${key}`).SetText(currentText(key))
    for (const key of NUM_KEYS) ed(`n-${key}`).SetText(String(currentNum(key)))
  }

  // ── 行构造器 ─────────────────────────────────────────────────────
  function selectRow(view: ViewT, o: {
    id: string; title: string; description?: string
    value: () => string; options: readonly { value: string; label: string }[]
    patch: (value: string) => Options
  }): Nd {
    return ui.settingsRow({ id: o.id, title: o.title, description: o.description }, ui.select({
      key: o.id, value: o.value(),
      options: o.options.map((x) => ({ value: x.value, label: x.label })),
      onChange: view.Handler((ev: { value?: string }) => {
        const v = String(ev?.value ?? '')
        if (v && v !== o.value()) commit(o.patch(v))
      }),
    }))
  }

  function switchRow(view: ViewT, o: {
    id: string; title: string; description?: string
    checked: () => boolean; patch: (checked: boolean) => Options
  }): Nd {
    return ui.settingsRow({ id: o.id, title: o.title, description: o.description }, ui.switch({
      key: o.id, checked: o.checked(),
      onChange: view.Handler((ev: { checked?: boolean }) => {
        const v = !!ev?.checked
        if (v !== o.checked()) commit(o.patch(v))
      }),
    }))
  }

  function textRow(view: ViewT, o: {
    id: string; title: string; description?: string
    editorKey: string; patch: (text: string) => Options
  }): Nd {
    return ui.settingsRow(
      { id: o.id, title: o.title, description: `${o.description ?? ''} ${t('settings.apply.hint')}`.trim() },
      ui.field({
        key: o.id, editor: ed(o.editorKey), clearable: true, size: 'small', w: 220,
        onSubmit: view.Handler(() => { commit(o.patch(ed(o.editorKey).Text().trim())) }),
      }),
    )
  }

  function numRow(view: ViewT, o: {
    id: string; title: string; description?: string
    numKey: (typeof NUM_KEYS)[number]; min?: number; patch: (value: number) => Options
  }): Nd {
    const editorKey = `n-${o.numKey}`
    return ui.settingsRow(
      { id: o.id, title: o.title, description: `${o.description ?? ''} ${t('settings.apply.hint')}`.trim() },
      ui.field({
        key: o.id, editor: ed(editorKey), clearable: true, size: 'small', w: 110,
        onSubmit: view.Handler(() => {
          const text = ed(editorKey).Text().trim()
          const value = Number(text)
          if (!Number.isFinite(value) || (o.min !== undefined && value < o.min)) {
            Toast.Error(t('settings.invalidNumber'), text)
            ed(editorKey).SetText(String(currentNum(o.numKey))) // 回滚到当前真值
            return
          }
          if (value === currentNum(o.numKey)) return // 同值不写——避免无谓的写盘+重载
          commit(o.patch(value))
        }),
      }),
    )
  }

  const sectionTitle = (key: keyof typeof en): Nd =>
    ui.text(t(key), { size: 13, weight: 'medium', lineHeight: 16, color: 'text-chrome', noWrap: true, pt: 14, pb: 4 })

  // ── 页面渲染 ─────────────────────────────────────────────────────
  function renderPage(view: ViewT): Nd {
    if (S.options === null) {
      return ui.col({ gap: 10, p: 16 }, [
        ui.text(S.error ? `${t('settings.loadFailed')} — ${S.error}` : '…', { size: 13, color: 'text-muted', wrap: true }),
        S.error
          ? ui.button({ key: 'retry', text: t('settings.retry'), size: 'small', onPress: view.Handler(() => { loadTruth() }) })
          : ui.spacer({ h: 1 }),
      ])
    }

    const cfg = S.cfg
    const body: Nd[] = []

    // 基本
    body.push(sectionTitle('section.basics'))
    body.push(selectRow(view, {
      id: 'field-mode', title: t('field.mode'), description: t('field.mode.desc'),
      value: () => cfg.mode,
      options: [
        { value: 'rescue', label: t('mode.rescue') },
        { value: 'cut', label: t('mode.cut') },
        { value: 'observe', label: t('mode.observe') },
      ],
      patch: (mode) => ({ mode }),
    }))
    body.push(selectRow(view, {
      id: 'field-language', title: t('field.language'), description: t('field.language.desc'),
      value: () => cfg.language,
      options: [
        { value: 'auto', label: t('language.auto') },
        { value: 'zh', label: t('language.zh') },
        { value: 'en', label: t('language.en') },
      ],
      patch: (language) => ({ language }),
    }))
    body.push(switchRow(view, {
      id: 'field-keeplang', title: t('field.keepLanguage'), description: t('field.keepLanguage.desc'),
      checked: () => cfg.keepLanguage,
      patch: (keepLanguage) => ({ keepLanguage }),
    }))
    body.push(textRow(view, {
      id: 'field-debuglog', title: t('field.debugLog'), description: t('field.debugLog.desc'),
      editorKey: 't-debugLog',
      patch: (text) => ({ debugLog: text === '' ? null : text }),
    }))

    // 救援
    body.push(sectionTitle('section.rescue'))
    body.push(numRow(view, {
      id: 'field-maxrescues', title: t('field.maxRescues'), description: t('field.maxRescues.desc'),
      numKey: 'maxRescues', min: 1, patch: numPatch('maxRescues'),
    }))
    body.push(numRow(view, {
      id: 'field-tempbump', title: t('field.temperatureBump'), description: t('field.temperatureBump.desc'),
      numKey: 'temperatureBump', min: 0, patch: numPatch('temperatureBump'),
    }))
    body.push(numRow(view, {
      id: 'field-bufferchars', title: t('field.bufferChars'), description: t('field.bufferChars.desc'),
      numKey: 'bufferChars', min: 256, patch: numPatch('bufferChars'),
    }))
    body.push(textRow(view, {
      id: 'field-rescueprompt', title: t('field.rescuePrompt'), description: t('field.rescuePrompt.desc'),
      editorKey: 't-rescuePrompt',
      patch: (text) => ({ rescuePrompt: text === '' ? null : text }),
    }))

    // 检测器
    body.push(sectionTitle('section.detectors'))
    const detectors = ['periodic', 'ngram', 'anchor', 'charrun', 'pool', 'intent'] as const
    for (const d of detectors) {
      body.push(switchRow(view, {
        id: `detector-${d}`, title: t(`detector.${d}` as never), description: t(`detector.${d}.desc` as never),
        checked: () => cfg.detectors[d],
        patch: (v) => ({ detectors: { [d]: v } }),
      }))
    }

    // 意图检测
    body.push(sectionTitle('section.intent'))
    body.push(textRow(view, {
      id: 'intent-toolpatterns', title: t('intent.toolPatterns'), description: t('intent.toolPatterns.desc'),
      editorKey: 't-toolPatterns',
      patch: (text) => ({ intent: { toolPatterns: text === '' ? null : text.split(/[,，]/).map((s) => s.trim()).filter(Boolean) } }),
    }))
    body.push(numRow(view, {
      id: 'intent-stall', title: t('intent.stallLimit'), description: t('intent.stallLimit.desc'),
      numKey: 'stallLimit', min: 1, patch: numPatchNested('intent', 'stallLimit'),
    }))
    body.push(numRow(view, {
      id: 'intent-novelty', title: t('intent.noveltyThreshold'), description: t('intent.noveltyThreshold.desc'),
      numKey: 'noveltyThreshold', min: 0, patch: numPatchNested('intent', 'noveltyThreshold'),
    }))
    body.push(numRow(view, {
      id: 'intent-similarity', title: t('intent.similarityThreshold'), description: t('intent.similarityThreshold.desc'),
      numKey: 'similarityThreshold', min: 0, patch: numPatchNested('intent', 'similarityThreshold'),
    }))
    body.push(numRow(view, {
      id: 'intent-history', title: t('intent.historySize'), description: t('intent.historySize.desc'),
      numKey: 'historySize', min: 1, patch: numPatchNested('intent', 'historySize'),
    }))

    // 高级阈值
    body.push(sectionTitle('section.advanced'))
    const thresholds: { key: (typeof NUM_KEYS)[number]; i18n: string; min?: number }[] = [
      { key: 'minPeriod', i18n: 'threshold.minPeriod' },
      { key: 'maxPeriod', i18n: 'threshold.maxPeriod' },
      { key: 'periodRepeats', i18n: 'threshold.periodRepeats', min: 2 },
      { key: 'runMinChars', i18n: 'threshold.runMinChars' },
      { key: 'ngramSize', i18n: 'threshold.ngramSize' },
      { key: 'ngramRepeats', i18n: 'threshold.ngramRepeats', min: 2 },
      { key: 'ngramWindow', i18n: 'threshold.ngramWindow' },
      { key: 'ngramStep', i18n: 'threshold.ngramStep' },
      { key: 'anchorSize', i18n: 'threshold.anchorSize' },
      { key: 'anchorWindow', i18n: 'threshold.anchorWindow' },
      { key: 'minDistinctChars', i18n: 'threshold.minDistinctChars' },
      { key: 'minSubstantiveRatio', i18n: 'threshold.minSubstantiveRatio' },
      { key: 'poolWindow', i18n: 'threshold.poolWindow' },
      { key: 'poolUnitMinChars', i18n: 'threshold.poolUnitMinChars' },
      { key: 'poolMinRepeats', i18n: 'threshold.poolMinRepeats', min: 2 },
    ]
    for (const th of thresholds) {
      body.push(numRow(view, {
        id: `th-${th.key}`, title: t(th.i18n as never),
        description: t(`${th.i18n}.desc` as never) !== `${th.i18n}.desc` ? t(`${th.i18n}.desc` as never) : undefined,
        numKey: th.key, min: th.min, patch: numPatchNested('thresholds', th.key),
      }))
    }

    // 配置文件路径——可发现性：让用户知道写去哪了
    if (S.path) {
      body.push(ui.text(S.path, { size: 12, color: 'text-faint', wrap: true, pt: 16 }))
    }

    return ui.col({ gap: 2, w: 'full' }, body)
  }

  // 首挂载即读真值
  loadTruth()

  ctx.AddSettingsPage({
    id: 'loop-recover',
    icon: 'extensions',
    title: t('settings.title'),
    description: t('settings.description'),
    entries: [
      { id: 'field-mode', title: t('field.mode'), description: t('field.mode.desc') },
      { id: 'field-debuglog', title: t('field.debugLog'), description: t('field.debugLog.desc') },
      { id: 'field-maxrescues', title: t('field.maxRescues'), description: t('field.maxRescues.desc') },
    ],
    render: (view: ViewT) => {
      // changed.Version() 驱动重渲染——view.Memo 不必要，页本身便宜
      void changed.Version()
      return renderPage(view)
    },
  })
})
