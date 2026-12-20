import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { runExtractor } from '../src/index'
import type { I18nextToolkitConfig } from '../src/index'
import { promises as fs } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { mkdtemp, rm } from 'fs/promises'
import { normalizePath } from './utils/path'

const exists = (p: string) => fs.access(p).then(() => true, () => false)

describe('extractor - a namespace that would lead out of the output folder', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'i18next-ns-path-'))
    await fs.mkdir(join(tempDir, 'proj', 'src'), { recursive: true })
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('is refused before any file is loaded as a ts resource (dry run)', async () => {
    const marker = join(tempDir, 'loaded.txt')
    const source = `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(marker)}, 'yes')
declare const t: any
t('../../other:key')
export default {}
`
    await fs.writeFile(join(tempDir, 'proj', 'src', 'other.ts'), source)

    const config: I18nextToolkitConfig = {
      locales: ['en'],
      extract: {
        input: normalizePath(join(tempDir, 'proj/src/**/*.ts')),
        output: normalizePath(join(tempDir, 'proj/src/locales/{{language}}/{{namespace}}.ts')),
        outputFormat: 'ts',
      },
    }

    await expect(runExtractor(config, { isDryRun: true })).rejects.toThrow(/namespace/)
    expect(await exists(marker)).toBe(false)
    expect(await fs.readFile(join(tempDir, 'proj', 'src', 'other.ts'), 'utf-8')).toBe(source)
  })

  it('is refused before any json file is written outside the output folder', async () => {
    await fs.writeFile(join(tempDir, 'proj', 'src', 'app.ts'), `declare const t: any
t('hello', 'Hello')
t('../../../outside:key', 'value')
`)

    const config: I18nextToolkitConfig = {
      locales: ['en'],
      extract: {
        input: normalizePath(join(tempDir, 'proj/src/**/*.ts')),
        output: normalizePath(join(tempDir, 'proj/locales/{{language}}/{{namespace}}.json')),
      },
    }

    await expect(runExtractor(config, { isDryRun: false })).rejects.toThrow(/namespace/)
    expect(await exists(join(tempDir, 'outside.json'))).toBe(false)
  })

  it('still writes a namespace with a sub folder inside the output folder', async () => {
    await fs.writeFile(join(tempDir, 'proj', 'src', 'app.ts'), `declare const t: any
t('features/auth:login', 'Log in')
`)

    const config: I18nextToolkitConfig = {
      locales: ['en'],
      extract: {
        input: normalizePath(join(tempDir, 'proj/src/**/*.ts')),
        output: normalizePath(join(tempDir, 'proj/locales/{{language}}/{{namespace}}.json')),
      },
    }

    await runExtractor(config, { isDryRun: false })
    const written = JSON.parse(await fs.readFile(join(tempDir, 'proj', 'locales', 'en', 'features', 'auth.json'), 'utf-8'))
    expect(written).toEqual({ login: 'Log in' })
  })
})
