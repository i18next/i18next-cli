import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { runRenameKey } from '../src/index'
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

describe('runRenameKey', () => {
  const testDir = join(process.cwd(), 'test-rename-temp')

  beforeEach(async () => {
    await mkdir(testDir, { recursive: true })
  })

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true })
  })

  describe('basic functionality', () => {
    it('should rename simple keys', async () => {
      const config = {
        locales: ['en', 'de'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      // Create test files
      await writeFile(join(testDir, 'test.ts'), "t('old.key')")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Old Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)
      expect(result.sourceFiles.length).toBeGreaterThan(0)
      expect(result.translationFiles.length).toBeGreaterThan(0)

      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('new.key')")

      const updatedTranslation = JSON.parse(
        await readFile(join(testDir, 'locales/en/translation.json'), 'utf-8')
      )
      expect(updatedTranslation.new.key).toBe('Old Value')
      expect(updatedTranslation.old?.key).toBeUndefined()
    })

    it('should rename keys with an ns option when the namespace is a folder (#324)', async () => {
      const config = {
        locales: ['en', 'de'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{namespace}}/{{language}}.json')
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('hello', { ns: 'common' })")
      await mkdir(join(testDir, 'locales/common'), { recursive: true })
      await writeFile(join(testDir, 'locales/common/en.json'), JSON.stringify({ hello: 'Hello' }))

      await runRenameKey(config, 'common:hello', 'common:greeting')

      expect(await readFile(join(testDir, 'test.ts'), 'utf-8')).toBe("t('greeting', { ns: 'common' })")
      expect(JSON.parse(await readFile(join(testDir, 'locales/common/en.json'), 'utf-8'))).toEqual({ greeting: 'Hello' })
    })

    it('should detect conflicts', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Old' }, new: { key: 'Exists' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(false)
      expect(result.conflicts?.length).toBeGreaterThan(0)
      expect(result.conflicts).toContain('en:new.key')
    })

    it('should handle namespace prefixes', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('common:button.submit')")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/common.json'),
        JSON.stringify({ button: { submit: 'Submit' } })
      )

      const result = await runRenameKey(config, 'common:button.submit', 'common:button.save')

      expect(result.success).toBe(true)

      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('common:button.save')")
    })

    it('should handle dry-run mode', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('old.key')")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Old Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key', { dryRun: true })

      expect(result.success).toBe(true)
      expect(result.sourceFiles.length).toBeGreaterThan(0)

      // Files should NOT be modified
      const code = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(code).toContain("t('old.key')")
      expect(code).not.toContain("t('new.key')")

      const translation = JSON.parse(
        await readFile(join(testDir, 'locales/en/translation.json'), 'utf-8')
      )
      expect(translation.old.key).toBe('Old Value')
      expect(translation.new?.key).toBeUndefined()
    })
  })

  describe('custom function names', () => {
    it('should respect custom function names', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          functions: ['translate', 'i18n.t']
        }
      }

      await writeFile(join(testDir, 'test.ts'), "translate('old.key')\ni18n.t('old.key')")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Old Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)

      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("translate('new.key')")
      expect(updatedCode).toContain("i18n.t('new.key')")
    })

    it('should handle wildcard function patterns', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          functions: ['*.translate', '*.t']
        }
      }

      await writeFile(
        join(testDir, 'test.ts'),
        "i18n.translate('old.key')\nctx.t('old.key')\napp.translate('old.key')"
      )
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Old Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)

      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("i18n.translate('new.key')")
      expect(updatedCode).toContain("ctx.t('new.key')")
      expect(updatedCode).toContain("app.translate('new.key')")
    })

    it('should handle trailing wildcard function patterns (e.g. "tProps.*")', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          functions: ['t', 'tProps.*']
        }
      }

      await writeFile(
        join(testDir, 'test.ts'),
        "tProps.label('old.key')\ntProps.title('old.key')\nother.label('old.key')"
      )
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Old Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)

      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("tProps.label('new.key')")
      expect(updatedCode).toContain("tProps.title('new.key')")
      // A different object must NOT be renamed
      expect(updatedCode).toContain("other.label('old.key')")
    })
  })

  describe('JSX components', () => {
    it('should rename keys in Trans components', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.tsx')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          transComponents: ['Trans']
        }
      }

      await writeFile(
        join(testDir, 'test.tsx'),
        '<Trans i18nKey="old.key">Default text</Trans>'
      )
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Old Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)

      const updatedCode = await readFile(join(testDir, 'test.tsx'), 'utf-8')
      expect(updatedCode).toContain('i18nKey="new.key"')
    })

    it('should handle different quote styles', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.tsx')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await writeFile(
        join(testDir, 'test.tsx'),
        `<Trans i18nKey='old.key'>Text</Trans>
<Trans i18nKey="old.key">Text</Trans>
<Trans i18nKey=\`old.key\`>Text</Trans>`
      )
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Old Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)

      const updatedCode = await readFile(join(testDir, 'test.tsx'), 'utf-8')
      expect(updatedCode).toContain("i18nKey='new.key'")
      expect(updatedCode).toContain('i18nKey="new.key"')
      expect(updatedCode).toContain('i18nKey=`new.key`')
    })
  })

  describe('multiple occurrences', () => {
    it('should rename all occurrences in a file', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await writeFile(
        join(testDir, 'test.ts'),
        `const a = t('old.key')
const b = t('old.key')
const c = t("old.key")
const d = t(\`old.key\`)`
      )
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Old Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)
      expect(result.sourceFiles[0].changes).toBe(4)

      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).not.toContain("'old.key'")
      expect(updatedCode).not.toContain('"old.key"')
      expect(updatedCode).not.toContain('`old.key`')
      expect((updatedCode.match(/new\.key/g) || []).length).toBe(4)
    })

    it('should rename across multiple files', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await writeFile(join(testDir, 'file1.ts'), "t('old.key')")
      await writeFile(join(testDir, 'file2.ts'), "t('old.key')")
      await writeFile(join(testDir, 'file3.ts'), "t('old.key')")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Old Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)
      expect(result.sourceFiles.length).toBe(3)

      for (let i = 1; i <= 3; i++) {
        const code = await readFile(join(testDir, `file${i}.ts`), 'utf-8')
        expect(code).toContain("t('new.key')")
      }
    })
  })

  describe('multiple locales', () => {
    it('should update all locale files', async () => {
      const config = {
        locales: ['en', 'de', 'fr'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('old.key')")

      for (const locale of ['en', 'de', 'fr']) {
        await mkdir(join(testDir, `locales/${locale}`), { recursive: true })
        await writeFile(
          join(testDir, `locales/${locale}/translation.json`),
          JSON.stringify({ old: { key: `Value in ${locale}` } })
        )
      }

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)
      expect(result.translationFiles.length).toBe(3)

      for (const locale of ['en', 'de', 'fr']) {
        const translation = JSON.parse(
          await readFile(join(testDir, `locales/${locale}/translation.json`), 'utf-8')
        )
        expect(translation.new.key).toBe(`Value in ${locale}`)
        expect(translation.old?.key).toBeUndefined()
      }
    })
  })

  describe('edge cases', () => {
    it('should return error for empty old key', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      const result = await runRenameKey(config, '', 'new.key')

      expect(result.success).toBe(false)
      expect(result.error).toContain('Old key cannot be empty')
    })

    it('should return error for empty new key', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      const result = await runRenameKey(config, 'old.key', '')

      expect(result.success).toBe(false)
      expect(result.error).toContain('New key cannot be empty')
    })

    it('should return error for identical keys', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      const result = await runRenameKey(config, 'same.key', 'same.key')

      expect(result.success).toBe(false)
      expect(result.error).toContain('Old and new keys are identical')
    })

    it('should handle missing translation files gracefully', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('old.key')")
      // Don't create translation file

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)
      expect(result.translationFiles.length).toBe(0)

      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('new.key')")
    })

    it('should handle keys not found in translation files', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('old.key')")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ different: { key: 'Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)
      expect(result.translationFiles.length).toBe(0) // No translation file updated

      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('new.key')")
    })

    it('should not rename partial key matches', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await writeFile(
        join(testDir, 'test.ts'),
        "t('old.key')\nt('old.key.nested')\nt('prefix.old.key')"
      )
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)
      expect(result.sourceFiles[0].changes).toBe(1) // Only exact match

      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('new.key')")
      expect(updatedCode).toContain("t('old.key.nested')") // Not changed
      expect(updatedCode).toContain("t('prefix.old.key')") // Not changed
    })
  })

  describe('flat vs nested keys', () => {
    it('should handle flat keys (keySeparator: false)', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          keySeparator: false as const
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('old.key')")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ 'old.key': 'Old Value' })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)

      const translation = JSON.parse(
        await readFile(join(testDir, 'locales/en/translation.json'), 'utf-8')
      )
      expect(translation['new.key']).toBe('Old Value')
      expect(translation['old.key']).toBeUndefined()
    })

    it('should rename from flat to nested structure', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          keySeparator: '.'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('flatkey')")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ flatkey: 'Flat Value' })
      )

      const result = await runRenameKey(config, 'flatkey', 'nested.new.key')

      expect(result.success).toBe(true)

      const translation = JSON.parse(
        await readFile(join(testDir, 'locales/en/translation.json'), 'utf-8')
      )
      expect(translation.nested.new.key).toBe('Flat Value')
      expect(translation.flatkey).toBeUndefined()
    })

    it('should rename keys the extractor stores flat because they contain the separator', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          keySeparator: '.'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('Loading...'); t('Hello. World'); t('common.ok')")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ 'Loading...': 'Loading...', 'Hello. World': 'Hello. World', common: { ok: 'OK' } })
      )

      expect((await runRenameKey(config, 'Loading...', 'Saving...')).success).toBe(true)
      expect((await runRenameKey(config, 'Hello. World', 'common.greeting')).success).toBe(true)
      expect((await runRenameKey(config, 'common.ok', 'Okay, thanks.')).success).toBe(true)

      const translation = JSON.parse(
        await readFile(join(testDir, 'locales/en/translation.json'), 'utf-8')
      )
      expect(translation).toEqual({
        'Saving...': 'Loading...',
        common: { greeting: 'Hello. World' },
        'Okay, thanks.': 'OK'
      })
    })
  })

  describe('translation file formats', () => {
    it('should keep the file format of the output path when outputFormat is not set', async () => {
      const config = {
        locales: ['en', 'de'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.ts')
        }
      }

      await writeFile(join(testDir, 'app.ts'), "t('hello')")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await mkdir(join(testDir, 'locales/de'), { recursive: true })
      await writeFile(join(testDir, 'locales/en/translation.ts'), 'export default {\n  "hello": "Hello"\n} as const;\n')
      await writeFile(join(testDir, 'locales/de/translation.ts'), 'export default {\n  "hello": "Hallo"\n} as const;\n')

      const result = await runRenameKey(config, 'hello', 'greeting')

      expect(result.success).toBe(true)
      expect(await readFile(join(testDir, 'locales/en/translation.ts'), 'utf-8'))
        .toBe('export default {\n  "greeting": "Hello"\n} as const;\n')
      expect(await readFile(join(testDir, 'locales/de/translation.ts'), 'utf-8'))
        .toBe('export default {\n  "greeting": "Hallo"\n} as const;\n')
    })

    it('should write YAML back to .yaml files when outputFormat is not set', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.yaml')
        }
      }

      await writeFile(join(testDir, 'app.ts'), "t('hello')")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(join(testDir, 'locales/en/translation.yaml'), 'hello: Hello\n')

      await runRenameKey(config, 'hello', 'greeting')

      expect(await readFile(join(testDir, 'locales/en/translation.yaml'), 'utf-8')).toBe('greeting: Hello\n')
    })
  })

  describe('string default value argument', () => {
    it('should rename t("key", "Default") calls with or without options', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await writeFile(join(testDir, 'test.ts'), [
        "t('key', 'Default')",
        't("key", "Hi {{name}}", { name })',
        "t(`key`, 'it\\'s')",
        "t('keyX', 'other')"
      ].join('\n'))
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(join(testDir, 'locales/en/translation.json'), JSON.stringify({ key: 'Value' }))

      const result = await runRenameKey(config, 'key', 'key2')

      expect(result.success).toBe(true)
      expect(await readFile(join(testDir, 'test.ts'), 'utf-8')).toBe([
        "t('key2', 'Default')",
        't("key2", "Hi {{name}}", { name })',
        "t(`key2`, 'it\\'s')",
        "t('keyX', 'other')"
      ].join('\n'))
    })

    it('should keep the default value when the ns option is added or removed', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('key', 'Default')\nt('other', 'Hi {{name}}', { ns: 'ns2', name })")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(join(testDir, 'locales/en/ns1.json'), JSON.stringify({ key: 'Value' }))
      await writeFile(join(testDir, 'locales/en/ns2.json'), JSON.stringify({ other: 'Hi {{name}}' }))

      expect((await runRenameKey(config, 'ns1:key', 'ns2:key')).success).toBe(true)
      expect((await runRenameKey(config, 'ns2:other', 'ns1:other')).success).toBe(true)

      expect(await readFile(join(testDir, 'test.ts'), 'utf-8')).toBe(
        "t('key', 'Default', { ns: 'ns2' })\nt('other', 'Hi {{name}}', {name})"
      )
    })
  })

  describe('selector api', () => {
    it('should rename keys used with the selector API', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await writeFile(join(testDir, 'test.ts'), 't(($) => $.old.key)')
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ old: { key: 'Selector Value' } })
      )

      const result = await runRenameKey(config, 'old.key', 'new.key')

      expect(result.success).toBe(true)

      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain('t(($) => $.new.key)')

      const updatedTranslation = JSON.parse(
        await readFile(join(testDir, 'locales/en/translation.json'), 'utf-8')
      )
      expect(updatedTranslation.new.key).toBe('Selector Value')
      expect(updatedTranslation.old?.key).toBeUndefined()
    })

    it('should rename keys used with the selector API using bracket notation', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }

      await writeFile(join(testDir, 'test.ts'), 't(($) => $["Old Key"])')
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/translation.json'),
        JSON.stringify({ 'Old Key': 'Selector Value' })
      )

      const result = await runRenameKey(config, 'Old Key', 'newKey')

      expect(result.success).toBe(true)

      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain('t(($) => $.newKey)')

      const updatedTranslation = JSON.parse(
        await readFile(join(testDir, 'locales/en/translation.json'), 'utf-8')
      )
      expect(updatedTranslation.newKey).toBe('Selector Value')
      expect(updatedTranslation['Old Key']).toBeUndefined()
    })
  })

  describe('namespace migration', () => {
    it('should move a key from one namespace to another', async () => {
      const config = {
        locales: ['en', 'de'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':'
        }
      }

      // Create a source file using the old namespace
      await writeFile(join(testDir, 'test.ts'), "t('ns1:move.key')")
      // Create translation files for both namespaces and locales
      for (const locale of ['en', 'de']) {
        await mkdir(join(testDir, `locales/${locale}`), { recursive: true })
        await writeFile(
          join(testDir, `locales/${locale}/ns1.json`),
          JSON.stringify({ move: { key: `Value in ${locale}` } })
        )
        await writeFile(
          join(testDir, `locales/${locale}/ns2.json`),
          JSON.stringify({})
        )
      }

      const result = await runRenameKey(config, 'ns1:move.key', 'ns2:move.key')

      expect(result.success).toBe(true)
      // Source file should be updated
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('ns2:move.key')")
      // Old key should be removed from ns1.json, new key should be in ns2.json
      for (const locale of ['en', 'de']) {
        const ns1 = JSON.parse(
          await readFile(join(testDir, `locales/${locale}/ns1.json`), 'utf-8')
        )
        const ns2 = JSON.parse(
          await readFile(join(testDir, `locales/${locale}/ns2.json`), 'utf-8')
        )
        expect(ns1.move?.key).toBeUndefined()
        expect(ns2.move.key).toBe(`Value in ${locale}`)
      }
    })
  })

  describe('namespace migration', () => {
    it('should move a key from one namespace to another', async () => {
      const config = {
        locales: ['en', 'de'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':'
        }
      }

      // Create a source file using the old namespace
      await writeFile(join(testDir, 'test.ts'), "t('ns1:move.key')")
      // Create translation files for both namespaces and locales
      for (const locale of ['en', 'de']) {
        await mkdir(join(testDir, `locales/${locale}`), { recursive: true })
        await writeFile(
          join(testDir, `locales/${locale}/ns1.json`),
          JSON.stringify({ move: { key: `Value in ${locale}` }, another: { keyHere: 'here' } })
        )
        await writeFile(
          join(testDir, `locales/${locale}/ns2.json`),
          JSON.stringify({ existing: { stuff: 'there' } })
        )
      }

      const result = await runRenameKey(config, 'ns1:move.key', 'ns2:move.key')

      expect(result.success).toBe(true)
      // Source file should be updated
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('ns2:move.key')")
      // Old key should be removed from ns1.json, new key should be in ns2.json
      for (const locale of ['en', 'de']) {
        const ns1 = JSON.parse(
          await readFile(join(testDir, `locales/${locale}/ns1.json`), 'utf-8')
        )
        const ns2 = JSON.parse(
          await readFile(join(testDir, `locales/${locale}/ns2.json`), 'utf-8')
        )
        expect(ns1.another.keyHere).toBe('here')
        expect(ns1.move?.key).toBeUndefined()
        expect(ns1.move).toBeUndefined() // because empty
        expect(ns2.move.key).toBe(`Value in ${locale}`)
        expect(ns2.existing.stuff).toBe('there')
      }
    })
  })

  describe('namespace migration (ns option)', () => {
    it('should update t("key", { ns: "ns2" }) to t("key") when renaming ns2:key to key', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('key', { ns: 'ns2' })\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns2.json'),
        JSON.stringify({ key: 'Value' })
      )
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({})
      )

      const result = await runRenameKey(config, 'ns2:key', 'key')
      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      // Should be exactly t('key'), no leading \b or other artifacts
      expect(updatedCode).toContain("t('key')")
      expect(updatedCode).not.toMatch(/\\bt\('key'\)/)
      expect(updatedCode).not.toContain("t('key', { ns: 'ns2' })")
    })

    it('should update t("key", { ns: "ns2" }) to t("key2") when renaming ns2:key to key2', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('key', { ns: 'ns2' })\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns2.json'),
        JSON.stringify({ key: 'Value' })
      )
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({})
      )

      const result = await runRenameKey(config, 'ns2:key', 'key2')
      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('key2')")
      expect(updatedCode).not.toContain("t('key', { ns: 'ns2' })")
      expect(updatedCode).not.toContain("t('key2', { ns: 'ns2' })")
    })

    it('should not update t("key", { ns: "ns2" }) since no ns1:key exists', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('key', { ns: 'ns2' })\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns2.json'),
        JSON.stringify({ key: 'Value' })
      )
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({})
      )

      const result = await runRenameKey(config, 'key', 'key2')
      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).not.toContain("t('key2', { ns: 'ns2' })")
      expect(updatedCode).toContain("t('key', { ns: 'ns2' })")
    })

    it('should update t("key", { ns: "ns1" }) to t("key", { ns: "ns2" })', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':'
        }
      }

      await writeFile(join(testDir, 'test.ts'), [
        "t('move.key', { ns: 'ns1' })",
        "t('move.key', { ns: \"ns1\" })",
        "t('move.key', { ns: `ns1` })"
      ].join('\n'))
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({ move: { key: 'Value' } })
      )
      await writeFile(
        join(testDir, 'locales/en/ns2.json'),
        JSON.stringify({})
      )

      const result = await runRenameKey(config, 'ns1:move.key', 'ns2:move.key')

      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('move.key', { ns: 'ns2' })")
      expect(updatedCode).toContain("t('move.key', { ns: \"ns2\" })")
      expect(updatedCode).toContain("t('move.key', { ns: `ns2` })")
      // Confirm translation file update
      const ns2 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns2.json'), 'utf-8')
      )
      expect(ns2.move.key).toBe('Value')
    })

    it('should not update t("ns1:key") when renaming "key" to "ns2:key" and back', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      // Create a source file with t('ns1:key') and t('key')
      await writeFile(join(testDir, 'test.ts'), "t('ns1:key')\nt('key')\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({ key: 'Value' })
      )
      await writeFile(
        join(testDir, 'locales/en/ns2.json'),
        JSON.stringify({})
      )

      // Rename 'key' to 'ns2:key'
      const result1 = await runRenameKey(config, 'key', 'ns2:key')
      expect(result1.success).toBe(true)
      let updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      // t('ns1:key') should NOT be changed
      expect(updatedCode).toContain("t('ns1:key')")
      // t('key') should be updated to t('key', { ns: 'ns2' })
      expect(updatedCode).toContain("t('key', { ns: 'ns2' })")

      // Now rename 'ns2:key' back to 'key'
      const result2 = await runRenameKey(config, 'ns2:key', 'key')
      expect(result2.success).toBe(true)
      updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      // t('ns1:key') should still NOT be changed
      expect(updatedCode).toContain("t('ns1:key')")
      // t('key', { ns: 'ns2' }) should be updated back to t('key')
      expect(updatedCode).toContain("t('key')")
    })
  })

  it('should update t("key") to t("key", { ns: "ns2" }) when moving from defaultNS', async () => {
    const config = {
      locales: ['en'],
      extract: {
        input: [join(testDir, '*.ts')],
        output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
        nsSeparator: ':',
        defaultNS: 'ns1'
      }
    }

    await writeFile(join(testDir, 'test.ts'), "t('move.key')\n")
    await mkdir(join(testDir, 'locales/en'), { recursive: true })
    await writeFile(
      join(testDir, 'locales/en/ns1.json'),
      JSON.stringify({ move: { key: 'Value' } })
    )
    await writeFile(
      join(testDir, 'locales/en/ns2.json'),
      JSON.stringify({})
    )

    const result = await runRenameKey(config, 'ns1:move.key', 'ns2:move.key')

    expect(result.success).toBe(true)
    const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
    expect(updatedCode).toContain("t('move.key', { ns: 'ns2' })")
    // Confirm translation file update
    const ns2 = JSON.parse(
      await readFile(join(testDir, 'locales/en/ns2.json'), 'utf-8')
    )
    expect(ns2.move.key).toBe('Value')
  })

  it('should not update t("ns1:key") when renaming "key" to "ns2:key" and back', async () => {
    const config = {
      locales: ['en'],
      extract: {
        input: [join(testDir, '*.ts')],
        output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
        nsSeparator: ':',
        defaultNS: 'ns1'
      }
    }

    // Create a source file with t('ns1:key') and t('key')
    await writeFile(join(testDir, 'test.ts'), "t('ns1:key')\nt('key')\n")
    await mkdir(join(testDir, 'locales/en'), { recursive: true })
    await writeFile(
      join(testDir, 'locales/en/ns1.json'),
      JSON.stringify({ key: 'Value' })
    )
    await writeFile(
      join(testDir, 'locales/en/ns2.json'),
      JSON.stringify({})
    )

    // Rename 'key' to 'ns2:key'
    const result1 = await runRenameKey(config, 'key', 'ns2:key')
    expect(result1.success).toBe(true)
    let updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
    // t('ns1:key') should NOT be changed
    expect(updatedCode).toContain("t('ns1:key')")
    // t('key') should be updated to t('key', { ns: 'ns2' })
    expect(updatedCode).toContain("t('key', { ns: 'ns2' })")

    // Now rename 'ns2:key' back to 'key'
    const result2 = await runRenameKey(config, 'ns2:key', 'key')
    expect(result2.success).toBe(true)
    updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
    // t('ns1:key') should still NOT be changed
    expect(updatedCode).toContain("t('ns1:key')")
    // t('key', { ns: 'ns2' }) should be updated back to t('key')
    expect(updatedCode).toContain("t('key')")
  })

  it('should update t("key", { ns: "ns1" }) to t("key", { ns: "ns2" })', async () => {
    const config = {
      locales: ['en'],
      extract: {
        input: [join(testDir, '*.ts')],
        output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
        nsSeparator: ':'
      }
    }

    await writeFile(join(testDir, 'test.ts'), [
      "t('move.key', { ns: 'ns1' })",
      "t('move.key', { ns: \"ns1\" })",
      "t('move.key', { ns: `ns1` })"
    ].join('\n'))
    await mkdir(join(testDir, 'locales/en'), { recursive: true })
    await writeFile(
      join(testDir, 'locales/en/ns1.json'),
      JSON.stringify({ move: { key: 'Value' } })
    )
    await writeFile(
      join(testDir, 'locales/en/ns2.json'),
      JSON.stringify({})
    )

    const result = await runRenameKey(config, 'ns1:move.key', 'ns2:move.key')

    expect(result.success).toBe(true)
    const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
    expect(updatedCode).toContain("t('move.key', { ns: 'ns2' })")
    expect(updatedCode).toContain("t('move.key', { ns: \"ns2\" })")
    expect(updatedCode).toContain("t('move.key', { ns: `ns2` })")
    // Confirm translation file update
    const ns2 = JSON.parse(
      await readFile(join(testDir, 'locales/en/ns2.json'), 'utf-8')
    )
    expect(ns2.move.key).toBe('Value')
  })

  it('should not update t("ns1:key") when renaming "key" to "ns2:key" and back', async () => {
    const config = {
      locales: ['en'],
      extract: {
        input: [join(testDir, '*.ts')],
        output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
        nsSeparator: ':',
        defaultNS: 'ns1'
      }
    }

    // Create a source file with t('ns1:key') and t('key')
    await writeFile(join(testDir, 'test.ts'), "t('ns1:key')\nt('key')\n")
    await mkdir(join(testDir, 'locales/en'), { recursive: true })
    await writeFile(
      join(testDir, 'locales/en/ns1.json'),
      JSON.stringify({ key: 'Value' })
    )
    await writeFile(
      join(testDir, 'locales/en/ns2.json'),
      JSON.stringify({})
    )

    // Rename 'key' to 'ns2:key'
    const result1 = await runRenameKey(config, 'key', 'ns2:key')
    expect(result1.success).toBe(true)
    let updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
    // t('ns1:key') should NOT be changed
    expect(updatedCode).toContain("t('ns1:key')")
    // t('key') should be updated to t('key', { ns: 'ns2' })
    expect(updatedCode).toContain("t('key', { ns: 'ns2' })")

    // Now rename 'ns2:key' back to 'key'
    const result2 = await runRenameKey(config, 'ns2:key', 'key')
    expect(result2.success).toBe(true)
    updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
    // t('ns1:key') should still NOT be changed
    expect(updatedCode).toContain("t('ns1:key')")
    // t('key', { ns: 'ns2' }) should be updated back to t('key')
    expect(updatedCode).toContain("t('key')")
  })

  describe('simultaneous key and namespace changes', () => {
    it('should update t("key", { user: "name" }) to t("key2", { user: "name" }) when renaming key to key2 (interpolation)', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('key', { user: 'name' })\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({ key: 'Value' })
      )

      const result = await runRenameKey(config, 'key', 'key2')
      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('key2', { user: 'name' })")
      expect(updatedCode).not.toContain("t('key', { user: 'name' })")
      // Confirm translation file update
      const ns1 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns1.json'), 'utf-8')
      )
      expect(ns1.key2).toBe('Value')
      expect(ns1.key).toBeUndefined()
    })

    it('should update t("ns1:key") to t("ns2:key") when renaming key to ns2:key', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('ns1:key')\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({ key: 'Value' })
      )
      await writeFile(
        join(testDir, 'locales/en/ns2.json'),
        JSON.stringify({})
      )

      const result = await runRenameKey(config, 'key', 'ns2:key')
      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('ns2:key')")
      expect(updatedCode).not.toContain("t('ns1:key')")
      // Confirm translation file update
      const ns2 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns2.json'), 'utf-8')
      )
      expect(ns2.key).toBe('Value')
      const ns1 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns1.json'), 'utf-8')
      )
      expect(ns1.key).toBeUndefined()
    })

    it('should update t("ns2:key2") to t("key") when renaming ns2:key2 to key', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('ns2:key2')\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns2.json'),
        JSON.stringify({ key2: 'Value' })
      )
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({})
      )

      const result = await runRenameKey(config, 'ns2:key2', 'key')
      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('key')")
      expect(updatedCode).not.toContain("t('ns2:key2')")
      // Confirm translation file update
      const ns1 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns1.json'), 'utf-8')
      )
      expect(ns1.key).toBe('Value')
      const ns2 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns2.json'), 'utf-8')
      )
      expect(ns2.key2).toBeUndefined()
    })

    it('should update t("ns1:key") to t("ns1:key2") when renaming key to key2', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('ns1:key')\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({ key: 'Value' })
      )

      const result = await runRenameKey(config, 'key', 'key2')
      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('ns1:key2')")
      expect(updatedCode).not.toContain("t('ns1:key')")
      // Confirm translation file update
      const ns1 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns1.json'), 'utf-8')
      )
      expect(ns1.key2).toBe('Value')
      expect(ns1.key).toBeUndefined()
    })

    it('should update t("ns1:key") to t("ns2:key2") when renaming key to ns2:key2', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('ns1:key')\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({ key: 'Value' })
      )
      await writeFile(
        join(testDir, 'locales/en/ns2.json'),
        JSON.stringify({})
      )

      const result = await runRenameKey(config, 'key', 'ns2:key2')
      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      expect(updatedCode).toContain("t('ns2:key2')")
      expect(updatedCode).not.toContain("t('ns1:key')")
      // Confirm translation file update
      const ns2 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns2.json'), 'utf-8')
      )
      expect(ns2.key2).toBe('Value')
      const ns1 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns1.json'), 'utf-8')
      )
      expect(ns1.key).toBeUndefined()
    })

    it('should NOT update t("key") when renaming ns2:key to key2 or ns1:key2', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('key')\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns2.json'),
        JSON.stringify({ key: 'Value' })
      )
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({})
      )

      // Rename ns2:key to key2
      const result1 = await runRenameKey(config, 'ns2:key', 'key2')
      expect(result1.success).toBe(true)
      let updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      // Should NOT be updated
      expect(updatedCode).toContain("t('key')")
      expect(updatedCode).not.toContain("t('key2')")

      // Rename ns2:key to ns1:key2
      const result2 = await runRenameKey(config, 'ns2:key', 'ns1:key2')
      expect(result2.success).toBe(true)
      updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      // Should still NOT be updated
      expect(updatedCode).toContain("t('key')")
      expect(updatedCode).not.toContain("t('key2')")
    })

    it('should update t("key") to t("key2", { ns: "ns2" }) when renaming key to ns2:key2', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('key')\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({ key: 'Value' })
      )
      await writeFile(
        join(testDir, 'locales/en/ns2.json'),
        JSON.stringify({})
      )

      const result = await runRenameKey(config, 'key', 'ns2:key2')
      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      // Should be exactly t('key2', { ns: 'ns2' })
      expect(updatedCode).toContain("t('key2', { ns: 'ns2' })")
      expect(updatedCode).not.toContain("t('key')")
      // Confirm translation file update
      const ns2 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns2.json'), 'utf-8')
      )
      expect(ns2.key2).toBe('Value')
    })

    it('should update t("key", { ns: "ns1" }) to t("key2", { ns: "ns2" }) when renaming key to ns2:key2', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('key', { ns: 'ns1' })\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({ key: 'Value' })
      )
      await writeFile(
        join(testDir, 'locales/en/ns2.json'),
        JSON.stringify({})
      )

      const result = await runRenameKey(config, 'key', 'ns2:key2')
      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      // Should be exactly t('key2', { ns: 'ns2' })
      expect(updatedCode).toContain("t('key2', { ns: 'ns2' })")
      expect(updatedCode).not.toContain("t('key', { ns: 'ns1' })")
      // Confirm translation file update
      const ns2 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns2.json'), 'utf-8')
      )
      expect(ns2.key2).toBe('Value')
    })

    it('should update t("key", { ns: "ns1" }) to t("key2", { ns: "ns1" }) when renaming ns1:key to ns1:key2', async () => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.ts')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json'),
          nsSeparator: ':',
          defaultNS: 'ns1'
        }
      }

      await writeFile(join(testDir, 'test.ts'), "t('key', { ns: 'ns1' })\n")
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      await writeFile(
        join(testDir, 'locales/en/ns1.json'),
        JSON.stringify({ key: 'Value' })
      )

      const result = await runRenameKey(config, 'ns1:key', 'ns1:key2')
      expect(result.success).toBe(true)
      const updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
      // Should be exactly t('key2', { ns: 'ns1' })
      expect(updatedCode).toContain("t('key2', { ns: 'ns1' })")
      expect(updatedCode).not.toContain("t('key', { ns: 'ns1' })")
      // Confirm translation file update
      const ns1 = JSON.parse(
        await readFile(join(testDir, 'locales/en/ns1.json'), 'utf-8')
      )
      expect(ns1.key2).toBe('Value')
    })
  })

  it('moves calls out of and back into the default namespace when defaultNS is not set (#348)', async () => {
    const config = {
      locales: ['en'],
      extract: {
        input: [join(testDir, '*.ts')],
        output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
      }
    }

    await writeFile(join(testDir, 'test.ts'), "t('title', { defaultValue: 'Title' })\nt('title')\n")
    await mkdir(join(testDir, 'locales/en'), { recursive: true })
    await writeFile(join(testDir, 'locales/en/translation.json'), JSON.stringify({ title: 'Title' }))
    await writeFile(join(testDir, 'locales/en/other.json'), JSON.stringify({}))

    expect((await runRenameKey(config, 'title', 'other:title')).success).toBe(true)
    let updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
    expect(updatedCode).toContain("t('title', { defaultValue: 'Title', ns: 'other' })")
    expect(updatedCode).toContain("t('title', { ns: 'other' })")

    expect((await runRenameKey(config, 'other:title', 'translation:title')).success).toBe(true)
    updatedCode = await readFile(join(testDir, 'test.ts'), 'utf-8')
    expect(updatedCode).toContain("t('title', {defaultValue: 'Title'})")
    expect(updatedCode).toContain("t('title')\n")
  })

  it('keeps ns in a call with other options when the namespace stays the same (#347)', async () => {
    const config = {
      locales: ['en'],
      extract: {
        input: [join(testDir, '*.ts')],
        output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
      }
    }

    await writeFile(join(testDir, 'test.ts'), "t('title', { ns: 'common', defaultValue: 'Title' })\n")
    await mkdir(join(testDir, 'locales/en'), { recursive: true })
    await writeFile(join(testDir, 'locales/en/common.json'), JSON.stringify({ title: 'Title' }))

    expect((await runRenameKey(config, 'common:title', 'common:heading')).success).toBe(true)
    expect(await readFile(join(testDir, 'test.ts'), 'utf-8')).toContain("t('heading', { ns: 'common', defaultValue: 'Title' })")
  })

  describe('calls with nested options and trailing commas', () => {
    const lines = (...code: string[]) => code.join('\n')
    const rename = async (code: string, namespaces: Record<string, any>, oldKey: string, newKey: string) => {
      const config = {
        locales: ['en'],
        extract: {
          input: [join(testDir, '*.tsx')],
          output: join(testDir, 'locales/{{language}}/{{namespace}}.json')
        }
      }
      await writeFile(join(testDir, 'test.tsx'), code)
      await mkdir(join(testDir, 'locales/en'), { recursive: true })
      for (const [ns, translations] of Object.entries(namespaces)) {
        await writeFile(join(testDir, `locales/en/${ns}.json`), JSON.stringify(translations))
      }
      expect((await runRenameKey(config, oldKey, newKey)).success).toBe(true)
      return readFile(join(testDir, 'test.tsx'), 'utf-8')
    }

    it('renames calls with braces in the options', async () => {
      const code = await rename(lines(
        "t('key', { defaultValue: 'Hi {{name}}', name })",
        "t('key', 'Hi {{user.name}}', { user: { name: 'Jan' } })",
        "t('key', { name: `{`, ns: 'translation' })",
        "t('key', { name, // don't {",
        "  size: 1 / 2 /* it's */ })",
        "t('key', { ns: 'other', user: { name: 'Jan' } })"
      ), { translation: { key: 'Hi {{name}}' } }, 'key', 'key2')

      expect(code).toBe(lines(
        "t('key2', { defaultValue: 'Hi {{name}}', name })",
        "t('key2', 'Hi {{user.name}}', { user: { name: 'Jan' } })",
        "t('key2', { name: `{`, ns: 'translation' })",
        "t('key2', { name, // don't {",
        "  size: 1 / 2 /* it's */ })",
        "t('key', { ns: 'other', user: { name: 'Jan' } })"
      ))
    })

    it('renames calls with a trailing comma', async () => {
      const code = await rename(lines(
        "t('key',)",
        't(',
        "  'key',",
        "  'Default',",
        ')',
        't(',
        "  'key',",
        '  { name },',
        ')'
      ), { translation: { key: 'Value' } }, 'key', 'key2')

      expect(code).toBe(lines(
        "t('key2',)",
        't(',
        "  'key2',",
        "  'Default',",
        ')',
        't(',
        "  'key2',",
        '  { name },',
        ')'
      ))
    })

    it('renames a string in braces in the i18nKey attribute', async () => {
      const code = await rename(lines(
        "<Trans i18nKey={'key'} />",
        '<Trans i18nKey={ "key" } />',
        '<Trans i18nKey={key} />'
      ), { translation: { key: 'Value' } }, 'key', 'key2')

      expect(code).toBe(lines(
        "<Trans i18nKey={'key2'} />",
        '<Trans i18nKey={ "key2" } />',
        '<Trans i18nKey={key} />'
      ))
    })

    it('moves calls with nested options and trailing commas to another namespace', async () => {
      const code = await rename(lines(
        "t('key', { defaultValue: 'Hi {{name}}', name })",
        "t('key',)",
        "t('key', { user: { name: 'Jan' } },)",
        "t('key', {",
        '  name, // who',
        '})'
      ), { translation: { key: 'Hi {{name}}' } }, 'key', 'other:key')

      expect(code).toBe(lines(
        "t('key', { defaultValue: 'Hi {{name}}', name, ns: 'other' })",
        "t('key', { ns: 'other' })",
        "t('key', { user: { name: 'Jan' }, ns: 'other' },)",
        "t('key', { ns: 'other', name, // who",
        ' })'
      ))
    })

    it('removes the ns option from between other options', async () => {
      const code = await rename(lines(
        "t('key', { count, ns: 'other', name })",
        "t('key', { user: { name: 'Jan' }, ns: 'other' })",
        "t('key', { ns: 'other' },)"
      ), { other: { key: 'Value' } }, 'other:key', 'key')

      expect(code).toBe(lines(
        "t('key', {count, name})",
        "t('key', {user: { name: 'Jan' }})",
        "t('key')"
      ))
    })
  })
})
