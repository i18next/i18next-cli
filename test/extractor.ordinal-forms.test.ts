import { vol } from 'memfs'
import { vi, describe, it, expect, beforeEach } from 'vitest'
import { extract } from '../src/index'
import type { I18nextToolkitConfig } from '../src/index'
import { pathEndsWith } from './utils/path'

vi.mock('fs/promises', async () => {
  const memfs = await vi.importActual<typeof import('memfs')>('memfs')
  return memfs.fs.promises
})
vi.mock('glob', () => ({ glob: vi.fn() }))

const ordinal = "t('place', { count: n, ordinal: true });"
const cardinal = "t('place', { count: n });"
const en = ['place_ordinal_one', 'place_ordinal_two', 'place_ordinal_few', 'place_ordinal_other']

describe('extractor: ordinal forms', () => {
  beforeEach(async () => {
    vol.reset()
    const { glob } = await import('glob')
    ;(glob as any).mockResolvedValue(['/src/App.tsx'])
  })

  const run = async (code: string, files: Record<string, Record<string, any>>, extractOptions: Partial<I18nextToolkitConfig['extract']> = {}, runOptions = {}) => {
    vol.fromJSON({ '/src/App.tsx': `const { t } = useTranslation('common')\n${code}` })
    for (const lng of Object.keys(files)) vol.fromJSON({ [`${process.cwd()}/locales/${lng}/common.json`]: JSON.stringify(files[lng]) })
    const results = await extract({
      locales: Object.keys(files),
      extract: { input: ['src/**/*.tsx'], output: 'locales/{{language}}/{{namespace}}.json', defaultNS: 'common', ...extractOptions },
    }, runOptions)
    return Object.fromEntries(Object.keys(files).map(lng => [lng, results.find(r => pathEndsWith(r.path, `/locales/${lng}/common.json`))?.newTranslations]))
  }

  it.each([
    ['t()', ordinal],
    ['the _ordinal suffix', "t('place_ordinal', { count: n });"],
    ['<Trans>', 'const a = <Trans t={t} i18nKey="place" count={n} ordinal />;'],
    ['a comment', "// t('place', { count: 1, ordinal: true })"],
  ])('writes the ordinal forms each language has, from %s', async (_, code) => {
    const { de, en: english, 'zh-CN': zh } = await run(code, { de: {}, en: {}, 'zh-CN': {} })
    expect(Object.keys(de!)).toEqual(['place_ordinal_other'])
    expect(Object.keys(english!)).toEqual(en)
    expect(Object.keys(zh!)).toEqual(['place_ordinal_other'])
  })

  it('writes them with Chinese as the primary language too', async () => {
    const { en: english, 'zh-CN': zh } = await run(ordinal, { 'zh-CN': {}, en: {} })
    expect(zh).toEqual({ place_ordinal_other: 'place' })
    expect(Object.keys(english!)).toEqual(en)
  })

  it.each(['de', 'es', 'zh-CN'])('keeps an existing place_ordinal_other in %s', async (lng) => {
    expect((await run(ordinal, { [lng]: { place_ordinal_other: 'P' } }))[lng]).toEqual({ place_ordinal_other: 'P' })
  })

  it('moves texts from the forms i18next falls back to', async () => {
    expect((await run(ordinal, { de: { place_one: 'x', place_other: '{{count}}.' } })).de).toEqual({ place_ordinal_other: '{{count}}.' })
    expect((await run(ordinal, { 'zh-CN': { place: 'B' } }))['zh-CN']).toEqual({ place_ordinal_other: 'B' })
    const { en: english } = await run(ordinal, { 'zh-CN': {}, en: { place_one: '1', place_other: 'O' } })
    expect(english).toMatchObject({ place_ordinal_one: '1', place_ordinal_other: 'O' })
  })

  it('does not hide the base text of a language with new forms', async () => {
    const { en: english } = await run(ordinal, { 'zh-CN': {}, en: { place: 'B' } }, { removeUnusedKeys: false })
    expect(english).toEqual({ place: 'B', ...Object.fromEntries(en.map(key => [key, 'B'])) })
  })

  it.each([['ordinal first', ordinal + cardinal], ['cardinal first', cardinal + ordinal]])('keeps both uses of one key apart, %s', async (_, code) => {
    const de = { place_one: '1', place_other: 'O', place_ordinal_other: '{{count}}.' }
    expect((await run(code, { de })).de).toEqual(de)
    // the cardinal text stays, and the ordinal key starts with the text i18next showed until now
    expect((await run(code, { 'zh-CN': { place_other: 'O' } }))['zh-CN']).toEqual({ place_other: 'O', place_ordinal_other: 'O' })
    expect((await run(code, { 'zh-CN': { place: 'B' } }))['zh-CN']).toEqual({ place: 'B', place_ordinal_other: 'B' })
    // a language that had ordinal keys before gets them as new keys
    expect((await run(code, { en: { place_one: '1', place_other: 'O' } })).en).toMatchObject({ place_ordinal_other: 'place' })
    expect(Object.keys((await run(code, { 'zh-CN': {}, en: {} })).en!).sort()).toEqual([...en, 'place_one', 'place_other'].sort())
  })

  it('updates the text with --sync-primary from a default in the code', async () => {
    const code = "t('place', { count: n, ordinal: true, defaultValue_ordinal_other: 'New' })"
    for (const existing of [{ place_ordinal_other: 'Old' }, { place_other: 'Old' }]) {
      expect((await run(code, { de: existing }, {}, { syncPrimaryWithDefaults: true })).de).toEqual({ place_ordinal_other: 'New' })
    }
    expect((await run(ordinal, { de: { place_ordinal_other: 'Old' } }, {}, { syncPrimaryWithDefaults: true })).de).toEqual({ place_ordinal_other: 'Old' })
  })

  it('fills the other languages from the text they showed, also next to a cardinal', async () => {
    const { en: english } = await run(ordinal + cardinal, { 'zh-CN': { place: '第' }, en: { place_one: '1', place_other: 'O' } })
    expect(english).toEqual({ place_one: '1', place_other: 'O', place_ordinal_one: '1', place_ordinal_two: '', place_ordinal_few: '', place_ordinal_other: 'O' })
  })

  it('keeps moved texts with omitMissingKeys', async () => {
    const { es } = await run(ordinal, { de: { place_other: 'D' }, es: { place_one: '1', place_other: 'O' } }, { omitMissingKeys: true })
    expect(es).toEqual({ place_ordinal_other: 'O' })
  })

  it('leaves null values and plain keys that look like an ordinal alone', async () => {
    expect((await run("t('a')", { en: { a: null } })).en).toEqual({ a: null })
    expect((await run("t('x_ordinal_other')", { en: { x_other: 'X' } })).en).toEqual({ x_ordinal_other: 'x_ordinal_other' })
  })

  it('leaves a text of the fallback namespace there', async () => {
    vol.fromJSON({ [`${process.cwd()}/locales/zh-CN/shared.json`]: JSON.stringify({ place: 'S' }) })
    const code = "t('place', { count: n, ordinal: true })"
    expect((await run(code, { 'zh-CN': {} }, { fallbackNS: 'shared' }))['zh-CN'] ?? {}).toEqual({})
  })

  it('does not take cardinal texts for ordinal ones when the fallback namespace has those', async () => {
    const shared = { place_ordinal_one: '1st', place_ordinal_two: '2nd', place_ordinal_few: '3rd', place_ordinal_other: 'nth' }
    const own = { place_one: '1', place_other: 'O' }
    vol.fromJSON({ [`${process.cwd()}/locales/en/shared.json`]: JSON.stringify(shared) })
    expect((await run(cardinal + ordinal, { en: own }, { fallbackNS: 'shared' })).en).toEqual(own)
  })

  it('does not take cardinal texts of the fallback namespace for ordinal ones', async () => {
    vol.fromJSON({ [`${process.cwd()}/locales/en/shared.json`]: JSON.stringify({ place_one: '1', place_other: 'O' }) })
    const { en: english } = await run(cardinal + ordinal, { en: {} }, { fallbackNS: 'shared' })
    expect(Object.keys(english!)).toEqual(en)
  })

  it('handles context', async () => {
    const { de } = await run("t('place', { count: n, ordinal: true, context: 'female' })", { de: { place_female_ordinal_other: 'F' } })
    expect(de).toEqual({ place_female_ordinal_other: 'F' })
  })
})
