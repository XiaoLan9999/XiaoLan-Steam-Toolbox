import { expect, it } from 'vitest'
import { formatBatchDateTime } from '../src/renderer/src/batch-date-format'

it('reuses one formatter per language across task rows and refreshes without caching formatted dates', () => {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }
  const NativeDateTimeFormat = Intl.DateTimeFormat
  const expected = { 'zh-CN': new NativeDateTimeFormat('zh-CN', options), en: new NativeDateTimeFormat('en-US', options) }
  const descriptor = Object.getOwnPropertyDescriptor(Intl, 'DateTimeFormat')!
  const locales: unknown[] = []
  Object.defineProperty(Intl, 'DateTimeFormat', { ...descriptor, value: new Proxy(NativeDateTimeFormat, {
    construct: (target, args) => { locales.push(args[0]); return Reflect.construct(target, args) }
  }) })
  try {
    for (const language of ['zh-CN', 'en'] as const) {
      expect(formatBatchDateTime(null, language)).toBeNull()
      expect(formatBatchDateTime(undefined, language)).toBeNull()
      expect(formatBatchDateTime('invalid-date', language)).toBeNull()
    }
    expect(locales).toEqual([])

    const times = Array.from({ length: 50 }, (_, index) => new Date(Date.UTC(2026, 8, 2, 8, 0, index)))
    for (let refresh = 0; refresh < 5; refresh++) {
      for (const language of ['zh-CN', 'en'] as const) {
        expect(times.map(time => formatBatchDateTime(time.toISOString(), language)))
          .toEqual(times.map(time => expected[language].format(time)))
      }
    }
    expect(locales).toEqual(['zh-CN', 'en-US'])
  } finally { Object.defineProperty(Intl, 'DateTimeFormat', descriptor) }
})
