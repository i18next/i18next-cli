import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

describe('package.json', () => {
  // A project installs i18next and react-i18next itself; an exact version here gave it a second copy of
  // i18next under node_modules/i18next-cli (#383). npm's `save-exact` writes exact versions on install.
  it('declares i18next and react-i18next as caret ranges, so a project keeps one copy of each', () => {
    expect(pkg.dependencies.i18next).toMatch(/^\^\d/)
    expect(pkg.dependencies['react-i18next']).toMatch(/^\^\d/)
  })

  // An exact version of any runtime dependency keeps `npm audit fix` and Dependabot from raising it in a project
  // that uses the cli: a fix such as minimatch 11.0.10 (#384) reached it only with our next release.
  it('declares every runtime dependency as a range, not an exact version', () => {
    const exact = Object.entries(pkg.dependencies as Record<string, string>)
      .filter(([, range]) => /^\d/.test(range))
      .map(([name, range]) => `${name}@${range}`)
    expect(exact).toEqual([])
  })
})
