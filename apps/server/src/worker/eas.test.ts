import { describe, expect, it } from 'vitest'
import { parseEasProfiles } from './eas.js'

describe('parseEasProfiles', () => {
  it('reads build types, defaults aab, and development clients', () => {
    const profiles = parseEasProfiles({
      build: {
        development: { developmentClient: true, android: { buildType: 'apk' } },
        preview: { distribution: 'internal' },
        production: { android: { buildType: 'app-bundle' }, autoIncrement: true },
        custom: { android: { buildType: 'apk' }, distribution: 'store' },
      },
    })
    expect(profiles).toEqual([
      { name: 'development', format: 'apk', distribution: null, developmentClient: true },
      { name: 'preview', format: 'aab', distribution: 'internal', developmentClient: false },
      { name: 'production', format: 'aab', distribution: null, developmentClient: false },
      { name: 'custom', format: 'apk', distribution: 'store', developmentClient: false },
    ])
  })

  it('returns an empty list when eas.json has no build section', () => {
    expect(parseEasProfiles({ cli: {} })).toEqual([])
  })

  it('rejects malformed documents', () => {
    expect(() => parseEasProfiles([])).toThrow(/objet JSON/)
    expect(() => parseEasProfiles({ build: [] })).toThrow(/invalide/)
    expect(() => parseEasProfiles({ build: 'nope' })).toThrow(/invalide/)
  })
})
