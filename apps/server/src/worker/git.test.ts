import { describe, expect, it, vi } from 'vitest'
import { checkRemoteHost, gitHost, isSafeBranch } from './git.js'

describe('isSafeBranch', () => {
  it('accepts ordinary branch names', () => {
    for (const branch of ['main', 'feat/login', 'release-2.1.0', 'fix_42']) {
      expect(isSafeBranch(branch)).toBe(true)
    }
  })

  it('rejects option injection and path escapes', () => {
    for (const branch of ['-upload-pack', 'a..b', 'a//b', 'a/', 'x.lock', 'a b', '']) {
      expect(isSafeBranch(branch)).toBe(false)
    }
  })
})

describe('gitHost', () => {
  it('extrait l’hôte des URLs et des remotes scp', () => {
    expect(gitHost('https://github.com/org/repo.git')).toBe('github.com')
    expect(gitHost('ssh://git@github.com/org/repo.git')).toBe('github.com')
    expect(gitHost('git@github.com:org/repo.git')).toBe('github.com')
    expect(gitHost('/home/user/repo')).toBeNull()
  })
})

describe('checkRemoteHost', () => {
  it('ne teste rien pour un chemin local', async () => {
    const lookup = vi.fn()
    await checkRemoteHost('/home/user/repo', { lookup })
    expect(lookup).not.toHaveBeenCalled()
  })

  it('réessaie une résolution DNS transitoire', async () => {
    const lookup = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }))
      .mockResolvedValueOnce({ address: '1.2.3.4', family: 4 })
    await checkRemoteHost('https://github.com/org/repo.git', {
      lookup,
      attempts: 2,
      retryDelayMs: 0,
    })
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('donne un message clair après un échec DNS persistant', async () => {
    await expect(
      checkRemoteHost('git@github.com:org/repo.git', {
        lookup: () => Promise.reject(Object.assign(new Error('not found'), { code: 'ENOTFOUND' })),
        attempts: 2,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow(/Impossible de joindre github\.com/)
  })
})
