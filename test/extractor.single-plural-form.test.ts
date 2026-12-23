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

// Chinese, Japanese and Korean have one plural form: a new count key is written as the base key,
// but forms that are already in the file are what i18next looks up first (#390)
describe('extractor: primary language with a single plural form', () => {
  beforeEach(async () => {
    vol.reset()
    const { glob } = await import('glob')
    ;(glob as any).mockResolvedValue(['/src/App.tsx'])
  })

  const run = async (code: string, existing: Record<string, any>, extractOptions: Partial<I18nextToolkitConfig['extract']> = {}, locales = ['zh-CN'], runOptions = {}) => {
    vol.fromJSON({
      '/src/App.tsx': `const { t } = useTranslation('common')\n${code}`,
      [`${process.cwd()}/locales/${locales[0]}/common.json`]: JSON.stringify(existing),
    })
    const results = await extract({
      locales,
      extract: {
        input: ['src/**/*.tsx'],
        output: 'locales/{{language}}/{{namespace}}.json',
        defaultNS: 'common',
        ...extractOptions,
      },
    }, runOptions)
    return Object.fromEntries(locales.map(lng => [lng, results.find(r => pathEndsWith(r.path, `/locales/${lng}/common.json`))?.newTranslations]))
  }

  it('keeps existing _zero and _other and adds no base key', async () => {
    const existing = { onlyOne_zero: 'Z', onlyOne_other: 'O' }
    expect((await run('t($ => $.onlyOne, { count: n })', existing))['zh-CN']).toEqual(existing)
    expect((await run("t('onlyOne', { count: n })", existing, { preservePatterns: ['common:onlyOne*'] }))['zh-CN']).toEqual(existing)
  })

  it('still writes the base key for a new key, and keeps one that is there', async () => {
    expect((await run("t('items', { count: n })", {}))['zh-CN']).toEqual({ items: 'items' })
    expect((await run("t('items', { count: n })", { items: 'B', items_zero: 'Z' }))['zh-CN']).toEqual({ items: 'B', items_zero: 'Z' })
    expect((await run("t('items', { count: n })", { items: 'B', items_other: 'O' }))['zh-CN']).toEqual({ items: 'B', items_other: 'O' })
  })

  it('does not drop a count key with the plural separator in its name', async () => {
    expect((await run("t('row_count', { count: n })", {}))['zh-CN']).toEqual({ row_count: 'row_count' })
    expect((await run("t('row_count', { count: n })", { row_count_other: 'O' }))['zh-CN']).toEqual({ row_count_other: 'O' })
    const both = await run("t('row_count', { count: n })", {}, {}, ['zh-CN', 'en'])
    expect(Object.keys(both.en!).sort()).toEqual(['row_count_one', 'row_count_other'])
  })

  it('keeps the forms of a key with context', async () => {
    const existing = { friend_male_other: 'M', friend_other: 'F' }
    expect((await run("t('friend', { count: n, context: 'male' })", existing))['zh-CN']).toMatchObject({ friend_male_other: 'M' })
  })

  it('updates the existing _other with --sync-primary, only from a default in the code', async () => {
    const sync = { syncPrimaryWithDefaults: true }
    expect((await run("t('items', 'New', { count: n })", { items_other: 'Old' }, {}, ['zh-CN'], sync))['zh-CN']).toEqual({ items_other: 'New' })
    expect((await run("t('items', { count: n })", { items_other: 'Old' }, {}, ['zh-CN'], sync))['zh-CN']).toEqual({ items_other: 'Old' })
  })

  it('keeps _zero of the key itself with context and disablePlurals', async () => {
    const existing = { items_zero: 'none', items_male: 'M' }
    expect((await run("t('items', { count: n, context: 'male' })", existing, { disablePlurals: true }, ['en'])).en).toMatchObject(existing)
  })

  it('does not touch cardinal texts when the key is used as an ordinal too', async () => {
    const code = "t('items', { count: n, ordinal: true }); t('items', { count: n })"
    expect((await run(code, { items_other: 'O' }))['zh-CN']).toMatchObject({ items_other: 'O' })
  })

  it('removes the forms of a key that is no longer used', async () => {
    expect((await run("t('a')", { b_zero: 'Z', b_other: 'O' }))['zh-CN']).toEqual({ a: 'a' })
  })

  it('keeps the forms of a nested count key with the plural separator in its name', async () => {
    const existing = { box: '$t(row_count, {"count": 1})', row_count_one: '1', row_count_other: 'O' }
    expect((await run("t('box', '$t(row_count, {\"count\": 1})')", existing, {}, ['en'])).en).toEqual(existing)
  })
})
