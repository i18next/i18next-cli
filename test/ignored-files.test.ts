import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findKeys } from '../src/extractor/core/key-finder'
import { runInstrumenter } from '../src/instrumenter/core/instrumenter'
import { Linter } from '../src/linter'
import { runRenameKey } from '../src/rename-key'
import { runTypesGenerator } from '../src/types-generator'
import { toGlobIgnore } from '../src/utils/file-utils'
import type { I18nextToolkitConfig } from '../src/index'

// Real files and the real glob on purpose: which files a pattern leaves out is glob's decision.
describe('files that are left out', () => {
  const logger = { info () {}, warn () {}, error () {} }
  let root: string
  let cwd: string

  // One key and one text per file, named after its folder
  const source = (name: string) => `export const A = () => <p title="Title of ${name}">{t('${name}')}</p>\n`
  const files = {
    own: 'apps/web/src/own.tsx',
    ownDependency: 'apps/web/node_modules/dep/ownDependency.tsx',
    neighbour: 'apps/admin/src/neighbour.tsx',
    neighbourDependency: 'apps/admin/node_modules/dep/neighbourDependency.tsx',
    ui: 'packages/ui/src/ui.tsx',
    uiDependency: 'packages/ui/node_modules/dep/uiDependency.tsx',
    uiBuild: 'packages/ui/dist/uiBuild.tsx',
    rootDependency: 'node_modules/dep/rootDependency.tsx',
  }

  beforeEach(async () => {
    cwd = process.cwd()
    root = await realpath(await mkdtemp(join(tmpdir(), 'i18next-cli-ignore-')))
    for (const [name, file] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true })
      await writeFile(join(root, file), source(name))
    }
  })

  afterEach(async () => {
    process.chdir(cwd)
    await rm(root, { recursive: true, force: true })
  })

  const configFor = (input: string | string[], ignore?: string[]): I18nextToolkitConfig => ({
    locales: ['en'],
    extract: { input, ignore, output: 'locales/{{language}}/{{namespace}}.json' },
  })

  const extracted = async (config: I18nextToolkitConfig) => [...(await findKeys(config, logger)).allKeys.values()].map(k => k.key).sort()
  const linted = async (config: I18nextToolkitConfig) => {
    const linter = new Linter(config, logger)
    const result = await linter.run()
    return Object.values(result.files).flat().map(i => i.text.replace('Title of ', '')).sort()
  }

  describe.each([
    ['the root of a monorepo', '.', '**/*.tsx', ['neighbour', 'own', 'ui', 'uiBuild']],
    ['a package, with an input above it', 'apps/web', '../../**/*.tsx', ['neighbour', 'own', 'ui', 'uiBuild']],
    ['a package, with another package as input', 'apps/web', ['src/**/*.tsx', '../../packages/ui/**/*.tsx'], ['own', 'ui', 'uiBuild']],
  ])('in %s', (_, folder, input, expected) => {
    beforeEach(() => { process.chdir(join(root, folder)) })

    it('extract and lint read no node_modules', async () => {
      expect(await extracted(configFor(input))).toEqual(expected)
      expect(await linted(configFor(input))).toEqual(expected)
    })

    it('extract and lint leave out what `ignore` names in any folder', async () => {
      const config = configFor(input, ['**/dist/**'])
      expect(await extracted(config)).toEqual(expected.filter(name => name !== 'uiBuild'))
      expect(await linted(config)).toEqual(expected.filter(name => name !== 'uiBuild'))
    })

    it('rename-key and instrument write to no node_modules', async () => {
      await runRenameKey(configFor(input), 'uiDependency', 'renamed', {}, logger)
      await runRenameKey(configFor(input), 'ui', 'renamed', {}, logger)
      await runInstrumenter(configFor(input), { isDryRun: false, isInteractive: false, quiet: true }, logger)

      expect(await readFile(join(root, files.uiDependency), 'utf-8')).toBe(source('uiDependency'))
      expect(await readFile(join(root, files.ui), 'utf-8')).toContain("t('renamed')")
    })
  })

  it('works for an absolute input outside the working directory', async () => {
    process.chdir(join(root, 'apps/web'))
    const input = `${root.replace(/\\/g, '/')}/packages/ui/**/*.tsx`
    expect(await extracted(configFor(input, ['**/dist/**']))).toEqual(['ui'])
  })

  describe('an input that names node_modules', () => {
    beforeEach(() => { process.chdir(join(root, 'apps/web')) })

    it('is read by extract, while the other inputs still skip it (#213)', async () => {
      const input = ['../../packages/**/*.tsx', '../../node_modules/dep/*.tsx', 'node_modules/dep/*.tsx']
      expect(await extracted(configFor(input))).toEqual(['ownDependency', 'rootDependency', 'ui', 'uiBuild'])
      expect(await extracted(configFor(input, ['../../node_modules/**']))).toEqual(['ownDependency', 'ui', 'uiBuild'])
    })

    it('is read by lint and rename-key for a package above, not in the working directory', async () => {
      const config = configFor(['src/**/*.tsx', '../../node_modules/dep/*.tsx', 'node_modules/dep/*.tsx'])
      expect(await linted(config)).toEqual(['own', 'rootDependency'])
      await runRenameKey(config, 'rootDependency', 'renamed', {}, logger)
      expect(await readFile(join(root, files.rootDependency), 'utf-8')).toContain("t('renamed')")
    })

    it('does not count when the pattern leaves it out', async () => {
      expect(await extracted(configFor(['../../packages/**/*.tsx', '!**/node_modules/**']))).toEqual(['ui', 'uiBuild'])
      expect(await extracted(configFor('../../packages/ui/!(node_modules)/**/*.tsx'))).toEqual(['ui', 'uiBuild'])
    })
  })

  it('types reads no translation files in node_modules', async () => {
    process.chdir(root)
    for (const [folder, key] of [['packages/ui/locales/en', 'own'], ['packages/ui/node_modules/dep/locales/en', 'foreign']]) {
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, `${key}.json`), '{ "a": "b" }')
    }
    await runTypesGenerator({ ...configFor('src/**'), types: { input: 'packages/**/locales/en/*.json', output: 'types/i18next.d.ts' } }, { quiet: true, logger })
    const resources = await readFile('types/resources.d.ts', 'utf-8')
    expect(resources).toContain('own')
    expect(resources).not.toContain('foreign')
  })

  it('repeats a pattern only as far up as the input leads', () => {
    expect(toGlobIgnore('src/**/*.tsx', ['**/dist/**', 'build/**'])).toEqual(['**/dist/**', 'build/**'])
    expect(toGlobIgnore(['src/**', '../../ui/**'], ['**/dist/**', 'build/**'])).toEqual(['**/dist/**', '../**/dist/**', '../../**/dist/**', 'build/**'])
    expect(toGlobIgnore('{src,../ui}/**', ['**/dist/**'])).toEqual(['**/dist/**', '../**/dist/**'])
    expect(toGlobIgnore('src/..more/**', ['**/dist/**'])).toEqual(['**/dist/**'])
  })
})
