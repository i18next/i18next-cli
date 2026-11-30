import { vol } from 'memfs'
import { resolve } from 'node:path'
import { vi, describe, it, expect, beforeEach } from 'vitest'
import { runLinter } from '../src/linter'
import type { I18nextToolkitConfig } from '../src/index'

vi.mock('fs/promises', async () => {
  const memfs = await vi.importActual<typeof import('memfs')>('memfs')
  return memfs.fs.promises
})
vi.mock('glob', () => ({ glob: vi.fn() }))

const SRC = resolve(process.cwd(), 'src/App.tsx')

describe('lint: a $t() nested in the key or default value (#373)', () => {
  beforeEach(async () => {
    vol.reset()
    const { glob } = await import('glob')
    ;(glob as any).mockResolvedValue([SRC])
  })

  it('takes the variables of a nested key from its inline options or the call, without requiring them of the call', async () => {
    const outer = 'You have $t(item_count, {"count": {{n}} }).'
    const config: I18nextToolkitConfig = {
      locales: ['en'],
      extract: { input: ['src/**/*.tsx'], output: 'locales/{{language}}/{{namespace}}.json', keySeparator: false, nsSeparator: false },
      lint: {},
    }
    vol.fromJSON({
      [SRC]: [
        `t(${JSON.stringify(outer)}, { n: 2 })`,
        "t('Empty $t(item_count, {\"count\": {{n}} })', { n: 2 })",
        "t('{{x}} and $t(who)', { x: 1, name: 'Ann' })",
        "t('{{x}} and $t(who, {\"name\": \"Bo\"})', { x: 1 })",
        `t(${JSON.stringify(outer)}, { nn: 2 })`,
      ].join('\n'),
      [resolve(process.cwd(), 'locales/en/translation.json')]: JSON.stringify({
        [outer]: outer,
        'Empty $t(item_count, {"count": {{n}} })': '',
        '{{x}} and $t(who)': '{{x}} and $t(who)',
        '{{x}} and $t(who, {"name": "Bo"})': '{{x}} and $t(who, {"name": "Bo"})',
        item_count_one: '{{count}} item',
        item_count_other: '{{count}} items',
        who: '{{name}}',
      }),
    })
    const result = await runLinter(config)
    expect((result.files[SRC] ?? []).map(({ text, line }) => ({ text, line }))).toEqual([
      { text: 'Interpolation parameter "n" was not provided', line: 5 },
      { text: 'Parameter "nn" is not used in translation string', line: 5 },
    ])
  })
})
