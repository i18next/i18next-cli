import { vol } from 'memfs'
import { vi, describe, it, expect, beforeEach } from 'vitest'
import { findKeys } from '../src/index'

vi.mock('fs/promises', async () => {
  const memfs = await vi.importActual<typeof import('memfs')>('memfs')
  return memfs.fs.promises
})
vi.mock('glob', () => ({ glob: vi.fn() }))

describe('extractor: keys behind a type assertion (react-i18next#1958)', () => {
  beforeEach(async () => {
    vol.reset()
    const { glob } = await import('glob')
    ;(glob as any).mockResolvedValue(['/src/App.tsx'])
  })

  const keys = async (code: string) => {
    vol.fromJSON({ '/src/App.tsx': `const { t } = useTranslation('common', { keyPrefix: 'grid' })\n${code}` })
    const { allKeys } = await findKeys({
      locales: ['en'],
      extract: { input: ['src/**/*.tsx'], output: 'locales/{{language}}/{{namespace}}.json', defaultNS: 'common' },
    })
    return Array.from(allKeys.values()).map(k => k.key).sort()
  }

  it.each(["'page' as never", "'page' as any", "'page' as string", "'page' satisfies string", "'page' as const"])('reads %s', async (expression) => {
    expect(await keys(`t(${expression})`)).toEqual(['grid.page'])
    expect(await keys(`const a = <Trans t={t} i18nKey={${expression}} />`)).toEqual(['grid.page'])
  })

  it('still takes the values a type names', async () => {
    expect(await keys("t(x as 'a' | 'b')")).toEqual(['grid.a', 'grid.b'])
    expect(await keys("t('a' as 'a' | 'b')")).toEqual(['grid.a', 'grid.b'])
  })

  it('finds nothing when neither the type nor the expression names a value', async () => {
    expect(await keys('t(props.key as string)')).toEqual([])
  })
})
