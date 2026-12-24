/**
 * opencode-loop-recover — 全局配置文件读写（server 端）。
 *
 * 自 Electron 时代 gui/main.ts 移植：桌面 main 进程死了，但写回语义不变——
 * 与 `opencode plugin add` 相同的候选路径解析 + tmp/rename 原子写；
 * opencode 的 config watcher 看到文件变化后自动重载 server 与 GUI 插件。
 */
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** 全局配置目录：与 @opencode/util/global 相同规则。 */
export function configDirectory(): string {
  if (process.env.OPENCODE_CONFIG_DIR) return process.env.OPENCODE_CONFIG_DIR
  const xdg = process.env.XDG_CONFIG_HOME ?? path.join(homedir(), '.config')
  return path.join(xdg, 'opencode')
}

/** 与 CLI resolveConfigPath 相同的候选顺序；都不存在时返回第一个。 */
export async function resolveConfigPath(): Promise<string> {
  const directory = configDirectory()
  const candidates = [
    path.join(directory, 'opencode.json'),
    path.join(directory, 'opencode.jsonc'),
    path.join(directory, '.opencode', 'opencode.json'),
    path.join(directory, '.opencode', 'opencode.jsonc'),
  ]
  for (const candidate of candidates) {
    const exists = await stat(candidate).then(
      (info) => info.isFile(),
      () => false,
    )
    if (exists) return candidate
  }
  return candidates[0]
}

export async function readConfigText(file: string): Promise<string> {
  return readFile(file, 'utf8').catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return '{}'
    throw error
  })
}

/** tmp/rename 原子写——config watcher 任何时候看到的都是完整文档。 */
export async function writeConfigAtomic(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, file)
}
