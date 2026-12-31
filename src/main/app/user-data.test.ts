import { describe, expect, it } from 'vitest'
import { join, resolve, sep } from 'node:path'
import { storePaths, userDataOverride, USER_DATA_ENV, type UserDataInputs } from './user-data'

const repo = resolve('/work/SkyHawkClient')
const base: UserDataInputs = { isPackaged: false, appPath: repo, env: {}, cwd: repo }

describe('userDataOverride', () => {
  it('keeps the default folder in a packaged build', () => {
    expect(userDataOverride({ ...base, isPackaged: true })).toBeNull()
  })

  it('uses <repo>/.userdata in a dev build', () => {
    expect(userDataOverride(base)).toBe(join(repo, '.userdata'))
  })

  it('honours the env override in a dev build', () => {
    const dir = resolve('/scratch/a')
    expect(userDataOverride({ ...base, env: { [USER_DATA_ENV]: dir } })).toBe(dir)
  })

  it('honours the env override in a packaged build', () => {
    const dir = resolve('/scratch/b')
    expect(userDataOverride({ ...base, isPackaged: true, env: { [USER_DATA_ENV]: dir } })).toBe(dir)
  })

  it('resolves a relative override against the working directory', () => {
    const cwd = resolve('/home/me')
    expect(userDataOverride({ ...base, cwd, env: { [USER_DATA_ENV]: 'tmp/ud' } })).toBe(
      join(cwd, 'tmp', 'ud')
    )
  })

  it('ignores a blank override', () => {
    expect(userDataOverride({ ...base, env: { [USER_DATA_ENV]: '  ' } })).toBe(
      join(repo, '.userdata')
    )
    expect(userDataOverride({ ...base, isPackaged: true, env: { [USER_DATA_ENV]: '' } })).toBeNull()
  })
})

// The file names the stores used when each asked electron for <userData> itself (R1.4a, P6).
describe('storePaths', () => {
  it('names the same three files under <userData> as before', () => {
    const dir = resolve('/u')
    const paths = storePaths(() => dir)
    expect(paths.configFile()).toBe(join(dir, 'config.json'))
    expect(paths.calibrationCacheFile()).toBe(join(dir, 'calibration-cache.json'))
    expect(paths.nodeMappingFile()).toBe(join(dir, 'node-mapping.json'))
  })

  it('keeps the update history outside the saved releases, which Clear deletes (#177)', () => {
    const paths = storePaths(() => resolve('/u'))
    expect(paths.firmwareHistoryFile()).toBe(join(resolve('/u'), 'firmware-history.json'))
    expect(paths.firmwareHistoryFile().startsWith(paths.firmwareDir() + sep)).toBe(false)
  })

  it('resolves <userData> at each use, as app.getPath did', () => {
    let dir = resolve('/first')
    const paths = storePaths(() => dir)
    dir = resolve('/second')
    expect(paths.nodeMappingFile()).toBe(join(dir, 'node-mapping.json'))
  })
})
