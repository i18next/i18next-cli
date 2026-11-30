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

describe('lint: an empty primary value (#374)', () => {
  beforeEach(async () => {
    vol.reset()
    const { glob } = await import('glob')
    ;(glob as any).mockResolvedValue([SRC])
  })

  it('checks the default value, else the key, like i18next renders for "" and a missing value', async () => {
    const config: I18nextToolkitConfig = {
      locales: ['en'],
      extract: { input: ['src/**/*.tsx'], output: 'locales/{{language}}/{{namespace}}.json', keySeparator: false, nsSeparator: false },
      lint: {},
    }
    vol.fromJSON({
      [SRC]: [
        "t('Hello {{name}}', { nmae: 'x' })",
        "t('greet', { defaultValue: 'Hi {{name}}', name: 'x' })",
        "t('greet', { defaultValue: 'Hi {{name}}' })",
        "t('{{count}} file', { count: 2, extra: 1 })",
        "t('mixed', { count: 2 })",
        "t('opaque', { name: 'x' })",
        "t('gone', { count: 2, defaultValue_one: 'one', defaultValue_other: '{{count}} for {{who}}' })",
      ].join('\n'),
      [resolve(process.cwd(), 'locales/en/translation.json')]: JSON.stringify({
        'Hello {{name}}': '',
        greet: '',
        '{{count}} file_one': '',
        '{{count}} file_other': '',
        // a form with text: the others fall back to it
        mixed_one: '',
        mixed_other: '{{count}} things',
        opaque: '',
      }),
    })
    const result = await runLinter(config)
    expect((result.files[SRC] ?? []).map(({ text, line }) => ({ text, line }))).toEqual([
      { text: 'Interpolation parameter "name" was not provided', line: 1 },
      { text: 'Parameter "nmae" is not used in translation string', line: 1 },
      { text: 'Interpolation parameter "name" was not provided', line: 3 },
      { text: 'Parameter "extra" is not used in translation string', line: 4 },
      { text: 'Interpolation parameter "who" was not provided', line: 7 },
    ])
  })
})
