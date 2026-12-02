import { describe, expect, it } from 'vitest'
import { compatibilityPublicationPlan, selectCompatibilityDraft } from '../scripts/publish-steam-compatibility.mjs'

describe('independent compatibility data publication', () => {
  it('allows the initial and strictly newer signed revision', () => {
    expect(compatibilityPublicationPlan({ revision: 1 }, 'a')).toEqual({ changed: true })
    expect(compatibilityPublicationPlan({ revision: 2 }, 'b', { revision: 1 }, 'a')).toEqual({ changed: true })
  })
  it('does not overwrite the same verified artifact', () => {
    expect(compatibilityPublicationPlan({ revision: 1 }, 'a', { revision: 1 }, 'a')).toEqual({ changed: false })
  })
  it('refuses replay, downgrade or changed bytes at an existing revision', () => {
    expect(() => compatibilityPublicationPlan({ revision: 1 }, 'a', { revision: 2 }, 'b')).toThrow('older')
    expect(() => compatibilityPublicationPlan({ revision: 2 }, 'b', { revision: 2 }, 'a')).toThrow('immutable')
  })
  it('finds an unpublished data draft without selecting software releases', () => {
    const draft = { id: 123, tag_name: 'steam-compatibility', draft: true }
    expect(selectCompatibilityDraft([{ tag_name: 'v0.18.3', draft: false }, draft])).toBe(draft)
    expect(selectCompatibilityDraft([{ tag_name: 'v0.18.3', draft: false }])).toBeUndefined()
  })
  it('refuses ambiguous or inconsistent fallback inventories', () => {
    const draft = { tag_name: 'steam-compatibility', draft: true }
    expect(() => selectCompatibilityDraft([draft, draft])).toThrow('Inconsistent')
    expect(() => selectCompatibilityDraft([{ ...draft, draft: false }])).toThrow('Inconsistent')
    expect(() => selectCompatibilityDraft(null)).toThrow('Invalid')
  })
})
