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

async function lint (lines: string[], translation: Record<string, any> = {}, extract: Partial<I18nextToolkitConfig['extract']> = {}) {
  const config: I18nextToolkitConfig = {
    locales: ['de'],
    extract: { input: ['src/**/*.tsx'], output: 'locales/{{language}}/{{namespace}}.json', ...extract },
    lint: {},
  }
  vol.fromJSON({
    [SRC]: lines.join('\n'),
    [resolve(process.cwd(), 'locales/de/translation.json')]: JSON.stringify(translation),
  })
  const result = await runLinter(config)
  return (result.files[SRC] ?? []).map(({ text, line }) => ({ text, line }))
}

describe('lint: formatter options at the root of the t() options (#375)', () => {
  beforeEach(async () => {
    vol.reset()
    const { glob } = await import('glob')
    ;(glob as any).mockResolvedValue([SRC])
  })

  it('does not report a root-level key as unused when the string formats an interpolation', async () => {
    expect(await lint([
      "t('a.twoArg', { defaultValue: 'Betrag: {{amount, currency}}', amount, currency })",
      "t('a.threeArg', 'Betrag: {{amount, currency}}', { amount, currency })",
      "t('a.perValue', { defaultValue: 'Betrag: {{amount, currency}}', amount, formatParams: { amount: { currency } } })",
      // the formatter gets the options next to a replace object too
      "t('a.replace', { defaultValue: 'Betrag: {{amount, currency}}', replace: { amount }, currency })",
      // a format with options in parentheses, and a selector call checked against the translation
      "t('a.date', { defaultValue: 'Am {{d, datetime(month: long)}}', d, year: 'numeric' })",
      't($ => $.a.selector, { amount, currency })',
    ], { a: { selector: 'Betrag: {{amount, currency}}' } })).toEqual([])
  })

  it('still reports an unused key in a string without a formatted interpolation', async () => {
    expect(await lint([
      "t('b.plain', { defaultValue: 'Hallo {{name}}', name, currency })",
    ])).toEqual([
      { text: 'Parameter "currency" is not used in translation string', line: 1 },
    ])
  })

  it('reports a misspelt variable next to a formatted interpolation only as not provided', async () => {
    // the cost of the rule: `amout` could be a formatter option, so it is not reported as unused
    expect(await lint([
      "t('c.typo', { defaultValue: 'Betrag: {{amount, currency}}', amout, currency })",
    ])).toEqual([
      { text: 'Interpolation parameter "amount" was not provided', line: 1 },
    ])
  })

  it('keeps reporting unused values in ICU, where t() options are values only', async () => {
    expect(await lint([
      "t('d.icu', { defaultValue: 'Betrag: {amount, number, ::currency/EUR}', amount, currency })",
    ], {}, { messageFormat: 'icu' })).toEqual([
      { text: 'Parameter "currency" is not used in translation string', line: 1 },
    ])
  })
})
