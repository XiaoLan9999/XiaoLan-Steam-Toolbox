const formatters: Partial<Record<'en-US' | 'zh-CN', Intl.DateTimeFormat>> = {}

export function formatBatchDateTime(value: string | null | undefined, language: string): string | null {
  if (!value) return null
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return null
  const locale = language === 'en' ? 'en-US' : 'zh-CN'
  const formatter = formatters[locale] ??= new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  })
  return formatter.format(timestamp)
}
