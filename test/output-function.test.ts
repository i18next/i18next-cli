import { describe, it, expect } from 'vitest'
import { validateExtractorConfig } from '../src/utils/validation'
import { getOutputPath } from '../src/utils/file-utils'
import type { I18nextToolkitConfig } from '../src/types'
import { isAbsolute, normalize, resolve } from 'node:path'

describe('extract.output as function / getOutputPath', () => {
  const baseConfig: I18nextToolkitConfig = {
    locales: ['en', 'de'],
    extract: {
      input: ['src/**/*.ts'],
      // placeholder string used for other tests; will be overridden below
      output: 'locales/{{language}}/{{namespace}}.json',
    },
  }

  it('validateExtractorConfig should accept a function for extract.output', () => {
    const cfg: I18nextToolkitConfig = {
      ...baseConfig,
      extract: {
        ...baseConfig.extract,
        // function does not contain template placeholders — should still be accepted
        output: (lng: string, ns?: string) => `packages/${ns ?? 'pkg'}/locales/${lng}/${ns ?? 'pkg'}.json`,
      },
    }

    expect(() => validateExtractorConfig(cfg)).not.toThrow()
  })

  it('getOutputPath should resolve string templates with namespace', () => {
    const out = getOutputPath('locales/{{language}}/{{namespace}}.json', 'en', 'common')
    expect(normalize(out)).toBe(normalize('locales/en/common.json'))
  })

  it('getOutputPath should remove namespace segment when namespace is undefined', () => {
    const out = getOutputPath('locales/{{language}}/{{namespace}}.json', 'en')
    expect(normalize(out)).toBe(normalize('locales/en.json'))
  })

  it('getOutputPath should call function outputs and return their result', () => {
    const fn = (lng: string, ns?: string) => `packages/${ns ?? 'shared'}/locales/${lng}/${ns ?? 'shared'}.json`
    const out = getOutputPath(fn, 'de', 'ui')
    expect(normalize(out)).toBe(normalize('packages/ui/locales/de/ui.json'))
  })

  it('getOutputPath should fallback to a sensible path if the function throws', () => {
    const badFn = () => { throw new Error('boom') }
    const out = getOutputPath(badFn as any, 'en')
    expect(normalize(out)).toBe(normalize('locales/en/translation.json'))
  })

  it('getOutputPath should keep namespaces with sub folders', () => {
    const out = getOutputPath('locales/{{language}}/{{namespace}}.json', 'en', 'features/auth')
    expect(normalize(out)).toBe(normalize('locales/en/features/auth.json'))
  })

  it('getOutputPath should keep a leading slash after a folder inside that folder', () => {
    const out = getOutputPath('locales/{{language}}/{{namespace}}.json', 'en', '/widgets/form')
    expect(normalize(out)).toBe(normalize('locales/en/widgets/form.json'))
    const fromFunction = getOutputPath((lng, ns) => `locales/${lng}/${ns}.json`, 'en', '/widgets/form')
    expect(normalize(fromFunction)).toBe(normalize('locales/en/widgets/form.json'))
  })

  it.each([
    '../../evil',
    'a/../../evil',
    '..',
    '..\\..\\evil',
    './evil',
    '.. /evil',
    'a/. ./evil',
    '...',
  ])('getOutputPath should refuse the namespace %j, whose segment of dots would leave its folder', (ns) => {
    expect(() => getOutputPath('locales/{{language}}/{{namespace}}.json', 'en', ns)).toThrow(/namespace/)
    expect(() => getOutputPath('{{namespace}}/{{language}}.json', 'en', ns)).toThrow(/namespace/)
    expect(() => getOutputPath((lng, n) => `locales/${lng}/${n}.json`, 'en', ns)).toThrow(/namespace/)
    expect(() => getOutputPath(undefined, 'en', ns)).toThrow(/namespace/)
  })

  it.each([
    ['/etc/evil', 'etc/evil'],
    ['\\evil', 'evil'],
  ])('getOutputPath should keep the namespace %j inside its folder where it starts the path', (ns, inside) => {
    expect(normalize(getOutputPath('{{namespace}}/{{language}}.json', 'en', ns))).toBe(normalize(`${inside}/en.json`))
    expect(normalize(getOutputPath((lng, n) => `${n}/${lng}.json`, 'en', ns))).toBe(normalize(`${inside}/en.json`))
    const root = resolve('project')
    expect(getOutputPath((lng, n) => resolve(root, 'locales', lng, `${n}.json`), 'en', ns)).toBe(resolve(root, 'locales', 'en', `${inside}.json`))
  })

  it.each(['', '/', '\\', '//'])('getOutputPath should refuse the empty namespace %j, which would leave the path at a root', (ns) => {
    expect(() => getOutputPath('{{namespace}}/{{language}}.json', 'en', ns)).toThrow(/namespace/)
    expect(() => getOutputPath((lng, n) => `${n}/${lng}.json`, 'en', ns)).toThrow(/namespace/)
  })

  it('getOutputPath should keep names with dots that are no dot segments', () => {
    expect(normalize(getOutputPath('locales/{{language}}/{{namespace}}.json', 'en', 'common.v2'))).toBe(normalize('locales/en/common.v2.json'))
    expect(normalize(getOutputPath('locales/{{language}}/{{namespace}}.json', 'en', 'a..b'))).toBe(normalize('locales/en/a..b.json'))
  })

  it('getOutputPath should not let a UNC-like namespace start the path at a root', () => {
    expect(isAbsolute(getOutputPath('{{namespace}}/{{language}}.json', 'en', '\\\\server\\share\\evil'))).toBe(false)
  })

  it.each(['C:evil', 'C:\\evil', '/C:/evil'])('getOutputPath should refuse the namespace %j with a drive letter', (ns) => {
    expect(() => getOutputPath('{{namespace}}/{{language}}.json', 'en', ns)).toThrow(/namespace/)
    expect(() => getOutputPath((lng, n) => `${n}/${lng}.json`, 'en', ns)).toThrow(/namespace/)
  })

  it('getOutputPath should refuse a namespace that would form ".." with the template', () => {
    expect(() => getOutputPath('locales/.{{namespace}}.json', 'en', './evil')).toThrow(/namespace/)
  })

  it('getOutputPath should insert a namespace with "$" as it is, not as a replacement pattern', () => {
    expect(normalize(getOutputPath('locales/../{{namespace}}.json', 'en', '$`$`package'))).toBe(normalize('$`$`package.json'))
    expect(normalize(getOutputPath('locales/{{language}}/{{namespace}}.json', 'en', "a$$b$&$'"))).toBe(normalize("locales/en/a$$b$&$'.json"))
  })

  it('getOutputPath should not check a namespace that a template without {{namespace}} leaves out', () => {
    expect(normalize(getOutputPath('locales/{{language}}.json', 'en', '../other'))).toBe(normalize('locales/en.json'))
  })
})
