export const MAX_LIST_BYTES = 1024 * 1024
export const MAX_GROUPS = 250
export const MAX_LIST_IDS = 10_000

export interface ListSnapshot {
  version: 1
  ownerSteamId: string
  blacklist: string[]
  groups: { name: string; color: string; members: string[] }[]
}

export interface CloudSettingsDocument {
  version: 1
  language: 'zh-CN' | 'en'
  theme: 'light' | 'dark'
  energySavingEnabled: boolean
  windowCloseMode: 'ask' | 'tray' | 'quit'
}

export function parseCloudSettings(value: unknown): CloudSettingsDocument {
  const { version, language, theme, energySavingEnabled, windowCloseMode } = record(value,
    ['version', 'language', 'theme', 'energySavingEnabled', 'windowCloseMode'])
  if (version !== 1 || (language !== 'zh-CN' && language !== 'en') || (theme !== 'light' && theme !== 'dark')
      || typeof energySavingEnabled !== 'boolean' || (windowCloseMode !== 'ask' && windowCloseMode !== 'tray' && windowCloseMode !== 'quit')) invalid()
  return { version, language, theme, energySavingEnabled, windowCloseMode }
}

function invalid(): never {
  throw new Error('Invalid list snapshot')
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) invalid()
  return value as Record<string, unknown>
}

export function isListSteamId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 17 && /^[0-9]{17}$/.test(value)
}

// Group uniqueness follows SQLite's built-in NOCASE collation.
export function listGroupKey(name: string): string {
  return name.replace(/[A-Z]/g, letter => letter.toLowerCase())
}

export function parseListSnapshot(value: unknown, expectedOwnerSteamId?: string): ListSnapshot {
  const document = record(value, ['version', 'ownerSteamId', 'blacklist', 'groups'])
  if (document.version !== 1 || !isListSteamId(document.ownerSteamId)) invalid()
  if (expectedOwnerSteamId !== undefined && document.ownerSteamId !== expectedOwnerSteamId) invalid()
  if (!Array.isArray(document.groups) || document.groups.length > MAX_GROUPS) invalid()

  let idCount = 0
  function ids(items: unknown): string[] {
    if (!Array.isArray(items) || (idCount += items.length) > MAX_LIST_IDS) invalid()
    const unique = new Set<string>()
    for (const item of items) {
      if (!isListSteamId(item) || unique.has(item)) invalid()
      unique.add(item)
    }
    return [...unique]
  }

  const blacklist = ids(document.blacklist)
  const names = new Set<string>()
  const groups = document.groups.map(item => {
    const { name, color, members } = record(item, ['name', 'color', 'members'])
    if (typeof name !== 'string' || !name || name !== name.trim() || [...name].length > 40
      || /[\p{Cc}\p{Cs}]/u.test(name)) invalid()
    const key = listGroupKey(name)
    if (names.has(key)) invalid()
    names.add(key)
    if (typeof color !== 'string' || color.length !== 7 || !/^#[a-f0-9]{6}$/i.test(color)) invalid()
    return { name, color, members: ids(members) }
  })
  return { version: 1, ownerSteamId: document.ownerSteamId, blacklist, groups }
}
