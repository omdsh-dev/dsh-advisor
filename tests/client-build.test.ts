/**
 * Client bundle contract (plan dsh-advisor-settings-n2, task 2 — KD-S5).
 * The build script (`scripts/build-client.mjs`) emits the closure-factory CJS
 * artifact the dsh web loader consumes; this test re-runs the build and
 * asserts the artifact contract:
 * - `lib/client.js` exists after the build;
 * - it calls `window.__ModuleLoader__.load({ id: 'dsh-advisor', factory })`;
 * - it is classic-script-safe: no `import.meta` and no top-level ESM
 *   `import`/`export` statements (the loader executes bundles as classic
 *   scripts, where either is a parse-time SyntaxError);
 * - purity: every `require('@deepseek-ai/…')` it emits names one of the
 *   frozen `CLIENT_EXTERNALS` entries (the platform seed table + the
 *   documented `@deepseek-ai/dsh-client-store` exemption) — any
 *   other `@deepseek-ai/*` VALUE import is a build error by contract
 *   (cross-plugin collaboration goes through cordis services; type-only
 *   imports are erased before resolution and never reach the bundle).
 *
 * The frozen table is deliberately restated here: it is the contract the
 * artifact is pinned to, independent of the build script's own copy.
 */

import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')

/** Frozen loader module table (mirror of dsh-private `web/src/platform.ts` + the client-store exemption). */
const CLIENT_EXTERNALS: readonly string[] = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-store',
]

/** Bundled entry id stamped into the load handoff. */
const BUNDLE_ID = 'dsh-advisor'

/** True when the client program contains `.tsx` sources (JSX must then compile to the automatic runtime). */
function programHasTsx(dir: string): boolean {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && programHasTsx(resolve(dir, entry.name))) return true
    if (entry.isFile() && entry.name.endsWith('.tsx')) return true
  }
  return false
}

describe('client bundle contract (scripts/build-client.mjs)', () => {
  it('builds lib/client.js from src/client/index.ts', () => {
    const result = spawnSync('node', ['scripts/build-client.mjs'], {
      cwd: repo,
      encoding: 'utf8',
    })
    expect(result.status, `build exit 0 — stderr:\n${result.stderr}`).toBe(0)
    const artifact = resolve(repo, 'lib/client.js')
    expect(existsSync(artifact), 'lib/client.js exists after the build').toBe(true)
  })

  it('emits resolved .js specifiers in the shipped client declarations', () => {
    const dtsRoot = resolve(repo, 'lib', 'client')
    const files = readdirSync(dtsRoot, { recursive: true })
      .map((entry) => String(entry))
      .filter((entry) => entry.endsWith('.d.ts'))
    expect(files.length).toBeGreaterThan(0)
    const offenders: string[] = []
    for (const file of files) {
      const text = readFileSync(resolve(dtsRoot, file), 'utf8')
      for (const match of text.matchAll(/from\s+['"](\.[^'"]+\.(?:ts|tsx))['"]/g)) {
        offenders.push(`${file}: ${match[0]}`)
      }
    }
    expect(offenders, 'relative .ts/.tsx imports in the shipped declaration tree').toEqual([])
  })

  it('emits the closure-factory load handoff with the dsh-advisor id', () => {
    const bundle = readFileSync(resolve(repo, 'lib/client.js'), 'utf8')
    expect(bundle).toContain('window.__ModuleLoader__.load(')
    expect(bundle).toContain(BUNDLE_ID)
    // plan dsh-advisor-web-config-flat-n10 (2026-09-26): the textarea
    // placeholder IS the built-in reviewer prompt (SSOT src/prompts.ts,
    // inlined by esbuild as a pure string constant) — a feature-text probe
    // pins the inlining.
    expect(bundle).toContain('independent reviewer')
  })

  it('is classic-script-safe: no import.meta and no top-level ESM statements', () => {
    const bundle = readFileSync(resolve(repo, 'lib/client.js'), 'utf8')
    expect(bundle).not.toContain('import.meta')
    expect(/(^|\n)\s*(import|export)\s/.test(bundle), 'no ESM import/export statements').toBe(false)
  })

  it('keeps the @deepseek-ai purity boundary: requires only name CLIENT_EXTERNALS entries', () => {
    const bundle = readFileSync(resolve(repo, 'lib/client.js'), 'utf8')
    const requires = [...bundle.matchAll(/require\(\s*["'](@deepseek-ai\/[^"']+)["']\s*\)/g)]
      .map((match) => match[1] as string)
    const offenders = [...new Set(requires)].filter((specifier) => !CLIENT_EXTERNALS.includes(specifier))
    expect(offenders, 'no @deepseek-ai value import outside the frozen externals table').toEqual([])
    // plan dsh-advisor-web-config-flat-n10 (2026-09-26): the flat card no
    // longer value-imports the native primitives library (the chevron icon
    // died with the collapsible chrome) — the vendor requirement pins the
    // absence, not just the purity allow-list.
    expect(bundle, 'no require of @deepseek-ai/dsh-client-ui-primitives')
      .not.toContain('require("@deepseek-ai/dsh-client-ui-primitives')
    // The type-only packages must never surface as runtime requires.
    for (const forbidden of [
      'dsh-client-connection', 'dsh-client-locale', 'dsh-client-ui-settings', 'dsh-client-ui-plugin-manager',
    ]) {
      expect(bundle, `no require of @deepseek-ai/${forbidden}`).not.toContain(`require("@deepseek-ai/${forbidden}`)
    }
  })

  it('compiles .tsx with the automatic JSX runtime: requires react/jsx-runtime, no free React global', () => {
    // T2 review Critical-1: the CLASSIC transform emits a free
    // `React.createElement` global that the loader module table does not
    // provide (it answers `react/jsx-runtime`, frozen in CLIENT_EXTERNALS,
    // but never a `React` global) -> `ReferenceError: React is not defined`
    // on first render. Whenever the program contains .tsx sources, the
    // bundle MUST require the automatic runtime and MUST NOT reference the
    // free-global pattern.
    const bundle = readFileSync(resolve(repo, 'lib/client.js'), 'utf8')
    if (!programHasTsx(resolve(repo, 'src/client'))) return // no JSX in program: nothing to assert
    expect(bundle, 'bundle requires react/jsx-runtime (automatic JSX runtime)').toMatch(
      /require\(\s*["']react\/jsx-runtime["']\s*\)/,
    )
    expect(bundle, 'no free-global React.createElement in the bundle').not.toMatch(/React\.createElement/)
  })

  it('inlines CSS Modules: style-injection wiring and hashed class-map export reach the bundle', () => {
    // plan dsh-advisor-plugin-config-card, task 2: the dsh-css-modules-inline
    // plugin compiles `*.module.css` (the advisor card imports
    // src/client/advisor-card.module.css) with lightningcss ([hash]_[local]
    // pattern, minified) and emits a guarded `<style data-plugin>` injection
    // stub that runs at factory execution. The loader cleans up plugin-owned
    // tags by `style[data-plugin=<id>]` + per-module `data-plugin-css`, so
    // the bundle MUST carry that wiring or the card renders unstyled.
    const bundle = readFileSync(resolve(repo, 'lib/client.js'), 'utf8')
    // F-1 regression (QC consolidated): the artifact must carry neither a raw
    // NUL byte nor the builder's absolute machine path — esbuild's virtual
    // CSS-module comment (`// dsh-css-modules:\0<abs path>.mjs`) leaks both and
    // the build script strips it before writing the artifact.
    expect(bundle, 'no raw NUL byte in the artifact (virtual-module comment stripped)').not.toContain('\u0000')
    expect(bundle, 'no builder machine path leak in the artifact').not.toContain('/Users/')
    // Idempotent injection: one <style> per module file, guarded by a
    // data-plugin-css presence check. Quote-agnostic: esbuild's printer
    // normalizes JS string quotes, so accept both.
    expect(bundle).toMatch(/document\.createElement\(['"]style['"]\)/)
    expect(bundle).toContain('data-plugin')
    expect(bundle).toContain('document.head.appendChild')
    // F-2 (QC consolidated): pin the attribution the loader cleanup keys on —
    // the web shell removes plugin-owned tags by `style[data-plugin=<id>]`, so
    // the stub must actually assign tag.dataset.plugin, not merely contain the
    // literal "data-plugin". Quote/whitespace-normalized assignment form.
    expect(bundle, 'tag.dataset.plugin attribution (loader cleanup key)').toMatch(/tag\.dataset\.plugin\s*=/)
    // tagId wiring: dsh-advisor/<basename> (the card css replaced the removed
    // section css — same commit, else the build gate fails).
    expect(bundle).toContain('dsh-advisor/advisor-card.module.css')
    // Hashed class-map export ([hash]_[local]): the card classes reach the
    // bundle as hashed names, and the map keys preserve the local names —
    // plan dsh-advisor-web-config-flat-n10 (2026-09-26): the collapsible
    // chrome classes (card/header/chevron/pending) are GONE with the flat
    // rebuild; the pin moves to the flat layout classes (field/footer/save).
    // The hash charset is lightningcss-internal and filename-dependent (the
    // absolute build path feeds it), so the prefix is matched loosely.
    expect(bundle).toMatch(/_(field|footer|save|input|textarea)/)
    expect(bundle).toMatch(/"field": "[A-Za-z0-9_]+_field"/)
    expect(bundle).toContain('"field"')
    expect(bundle).toContain('"footer"')
    expect(bundle).toContain('"save"')
    // The collapsed-chrome classes must not resurface.
    expect(bundle).not.toContain('"card"')
    expect(bundle).not.toContain('"header"')
    expect(bundle).not.toContain('"chevronOpen"')
  })

  it('declares the dsh.client client-bundle contract', () => {
    // plan dsh-advisor-settings-ui-n3, task 3 (T3-1.5): the upstream host
    // reads the client-bundle declaration from `pkg.dsh.client` with NO
    // `dshClient` backward-compat fallback — the legacy top-level field must
    // stay gone or the advisor client half would not load after restart.
    const pkg = JSON.parse(readFileSync(resolve(repo, 'package.json'), 'utf8')) as {
      dsh?: { client?: { inject?: string[]; platform?: string } }
      dshClient?: unknown
    }
    expect(pkg.dsh?.client, 'pkg.dsh.client exists').toBeTruthy()
    expect(typeof pkg.dsh?.client, 'pkg.dsh.client is an object').toBe('object')
    expect(pkg.dsh?.client?.platform).toBe('web')
    expect(pkg.dsh?.client?.inject).toEqual(
      expect.arrayContaining([
        '@deepseek-ai/dsh-client-store',
        '@deepseek-ai/dsh-client-ui-plugin-manager',
        '@deepseek-ai/dsh-client-locale',
      ]),
    )
    expect(pkg.dshClient, 'legacy top-level dshClient field is gone').toBeUndefined()
  })

  it('registers into the Plugins-page card slot the host actually declares', () => {
    // 0.1.6-alpha.2 seam: the 0.1.5-rc.2 `settings.plugin.item` keyed slot is
    // gone from the shell (ui-plugin-config → ui-plugin-manager), and
    // `ctx.slots.inject` waits for a declaration that never lands — so a
    // registration into the dead seat is a SILENT no-op and the card simply
    // never mounts (no error anywhere). Pin the emitted artifact to the seat
    // the host declares, and keep the dead key out of it: a future seat move
    // must fail this test rather than disappear at runtime.
    const bundle = readFileSync(resolve(repo, 'lib/client.js'), 'utf8')
    expect(bundle, 'registers into plugins.bundle.config').toContain('plugins.bundle.config')
    expect(bundle, 'keyed by the bundle package name the page dispatches').toContain('"dsh-advisor"')
    expect(bundle, 'no registration into the removed settings.plugin.item seat')
      .not.toContain('settings.plugin.item')
  })
})
