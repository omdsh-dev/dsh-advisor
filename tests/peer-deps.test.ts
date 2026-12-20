/**
 * Registry peer contract: the private `@deepseek-ai/*` packages are
 * peerDependencies ONLY (never devDependencies / dependencies), resolved from
 * the npm registry at dev time via `autoInstallPeers` + the `.npmrc` auth
 * token — no local link farm. Data-driven over the ACTUAL package.json, so
 * the peer set can grow without this test silently going stale.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const root = JSON.parse(readFileSync(resolve(repo, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>
  keywords?: string[]
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

const deepseekKeys = (field: Record<string, string> | undefined): string[] =>
  Object.keys(field ?? {}).filter((name) => name.startsWith('@deepseek-ai/')).sort()

describe('registry peer contract (dsh line from npm, no link farm)', () => {
  it('every @deepseek-ai/* entry is a peerDependency and appears in no other dependency field', () => {
    const peers = deepseekKeys(root.peerDependencies)
    expect(peers.length).toBeGreaterThan(0)
    for (const name of peers) {
      expect(root.dependencies?.[name], `${name} in dependencies`).toBeUndefined()
      expect(root.devDependencies?.[name], `${name} in devDependencies`).toBeUndefined()
      expect(root.optionalDependencies?.[name], `${name} in optionalDependencies`).toBeUndefined()
    }
  })

  it('every @deepseek-ai/dsh-* peer shares one identical range from package.json', () => {
    const dshPeers = Object.entries(root.peerDependencies ?? {})
      .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
    expect(dshPeers.length).toBeGreaterThan(0)
    const [first, ...rest] = dshPeers
    const [firstName, firstRange] = first
    expect(firstRange.trim(), firstName).not.toBe('')
    for (const [name, range] of rest) {
      expect(range, name).toBe(firstRange)
    }
  })

  it('uses the scoped schemastery peer supplied by the dsh line', () => {
    // ^3.20.0 tracks what the 0.3.0-rc.3 dsh line supplies
    // (`~3.20.0` in dsh-settings); 3.18.4 is the floor the volatile
    // live fields need (`.volatile()` — Schema meta `volatile` +
    // resolve-to-reference — landed there).
    expect(root.peerDependencies?.['@deepseek-ai/schemastery']).toBe('^3.20.0')
    expect(root.peerDependencies?.schemastery).toBeUndefined()
    expect(root.devDependencies?.schemastery).toBeUndefined()
  })

  it('autoInstallPeers is enabled (registry resolution, no link farm)', () => {
    const workspace = readFileSync(resolve(repo, 'pnpm-workspace.yaml'), 'utf8')
    expect(workspace).toMatch(/autoInstallPeers\s*:\s*true/)
  })

  it('ships prebuilt lib with no install hooks; dsh:link scripts and the link-farm script are gone', () => {
    expect(root.scripts.prepare).toBeUndefined()
    for (const hook of ['preinstall', 'install', 'postinstall']) {
      expect(root.scripts[hook], hook).toBeUndefined()
    }
    expect(root.scripts.prepack).toBe('pnpm build')
    expect(existsSync(resolve(repo, 'lib', 'index.js'))).toBe(true)
    expect(existsSync(resolve(repo, 'lib', 'client.js'))).toBe(true)
    const tracked = execFileSync('git', ['ls-files', '--error-unmatch', 'lib/index.js', 'lib/client.js'], { cwd: repo, encoding: 'utf8' })
    expect(tracked.trim().split('\n').sort()).toEqual(['lib/client.js', 'lib/index.js'])
    expect(root.scripts['dsh:link']).toBeUndefined()
    expect(root.scripts['dsh:link:check']).toBeUndefined()
    expect(existsSync(resolve(repo, 'scripts', 'setup-dsh-links.mjs'))).toBe(false)
  })

  it('package is tagged dsh / dsh-plugin for npm discovery', () => {
    expect(root.keywords).toContain('dsh')
    expect(root.keywords).toContain('dsh-plugin')
  })
})
