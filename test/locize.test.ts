import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { runLocizeSync, LocizeCommandError, maskApiKey } from '../src/locize'
import { pathEndsWith } from './utils/path'
import type { I18nextToolkitConfig } from '../src/types'
import spawn from 'nano-spawn'
import { prompt } from '../src/utils/prompt'

vi.mock('../src/utils/prompt')
vi.mock('nano-spawn')

describe('locize', () => {
  let consoleErrorSpy: any
  let exitSpy: any
  let mockConfig: I18nextToolkitConfig

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(process, 'cwd').mockReturnValue('/')

    mockConfig = {
      locales: ['en'],
      extract: {
        input: ['src/'],
        output: 'locales/{{language}}/{{namespace}}.json',
      },
      locize: {
        projectId: 'test-project-id',
      },
    }

    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('should call spawn with the correct arguments for a successful sync', async () => {
    vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
    await runLocizeSync(mockConfig)
    // Find the call that runs the actual `sync` command (the first call is `--version`)
    const calls = vi.mocked(spawn).mock.calls
    const syncCall = calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('sync'))
    expect(syncCall).toBeDefined()
    const syncArgs = syncCall![1] as string[]
    expect(syncArgs).toEqual(expect.arrayContaining(['sync', '--project-id', 'test-project-id']))

    // Ensure the --path value ends with 'locales' in a cross-platform safe way
    const pathIndex = syncArgs.findIndex(a => a === '--path')
    expect(pathIndex).toBeGreaterThan(-1)
    const pathValue = syncArgs[pathIndex + 1]
    expect(pathEndsWith(pathValue, '/locales')).toBe(true)
    // Ensure options were passed (stdio: 'pipe')
    const syncOptions = (syncCall as unknown as any[])[2]
    expect(syncOptions).toEqual(expect.objectContaining({ stdio: 'pipe' }))
  })

  it('should forward --cdn-type to download and migrate, not only sync', async () => {
    // Guards the #156 class of bug: the option was once forwarded for sync only.
    vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
    mockConfig.locize!.cdnType = 'pro'
    const { runLocizeDownload, runLocizeMigrate } = await import('../src/locize')

    await runLocizeDownload(mockConfig)
    const downloadCall = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('download'))
    expect(downloadCall).toBeDefined()
    expect(downloadCall![1] as string[]).toEqual(expect.arrayContaining(['--cdn-type', 'pro']))

    vi.mocked(spawn).mockClear()
    await runLocizeMigrate(mockConfig)
    const migrateCall = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('migrate'))
    expect(migrateCall).toBeDefined()
    expect(migrateCall![1] as string[]).toEqual(expect.arrayContaining(['--cdn-type', 'pro']))
  })

  it('should forward --reference-language-only false when --src-lng-only is "false"', async () => {
    vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
    await runLocizeSync(mockConfig, { srcLngOnly: 'false' })
    const syncCall = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('sync'))
    const syncArgs = syncCall![1] as string[]
    const idx = syncArgs.findIndex(a => a === '--reference-language-only')
    expect(idx).toBeGreaterThan(-1)
    expect(syncArgs[idx + 1]).toBe('false')
  })

  it('should forward --reference-language-only true when --src-lng-only is "true"', async () => {
    vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
    await runLocizeSync(mockConfig, { srcLngOnly: 'true' })
    const syncCall = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('sync'))
    const syncArgs = syncCall![1] as string[]
    const idx = syncArgs.findIndex(a => a === '--reference-language-only')
    expect(idx).toBeGreaterThan(-1)
    expect(syncArgs[idx + 1]).toBe('true')
  })

  it('should forward the boolean from config (sourceLanguageOnly: false)', async () => {
    vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
    await runLocizeSync({ ...mockConfig, locize: { ...mockConfig.locize, sourceLanguageOnly: false } })
    const syncCall = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('sync'))
    const syncArgs = syncCall![1] as string[]
    const idx = syncArgs.findIndex(a => a === '--reference-language-only')
    expect(idx).toBeGreaterThan(-1)
    expect(syncArgs[idx + 1]).toBe('false')
  })

  it('should forward --changed-only and --base to locize-cli sync', async () => {
    vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
    await runLocizeSync(mockConfig, { changedOnly: true, base: 'develop' })
    const syncCall = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('sync'))
    const syncArgs = syncCall![1] as string[]
    expect(syncArgs).toEqual(expect.arrayContaining(['--changed-only', 'true', '--base', 'develop']))
  })

  it('should not forward --changed-only when omitted', async () => {
    vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
    await runLocizeSync(mockConfig)
    const syncCall = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('sync'))
    const syncArgs = syncCall![1] as string[]
    expect(syncArgs).not.toContain('--changed-only')
    expect(syncArgs).not.toContain('--base')
  })

  it('should not forward --reference-language-only when --src-lng-only is omitted', async () => {
    vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
    await runLocizeSync(mockConfig)
    const syncCall = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('sync'))
    const syncArgs = syncCall![1] as string[]
    expect(syncArgs).not.toContain('--reference-language-only')
  })

  it('should exit gracefully if locize-cli is not found', async () => {
    const error: any = new Error('Not found')
    error.code = 'ENOENT'
    vi.mocked(spawn).mockRejectedValue(error)
    await runLocizeSync(mockConfig)
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('`locize-cli` command not found'))
    expect(exitSpy).toHaveBeenCalledWith(1)
  })

  it('should trigger interactive setup on auth failure and retry with new credentials', async () => {
    const authError: any = new Error('Auth failed')
    authError.stderr = 'missing required argument'
    // Mock the entire sequence of spawn calls
    vi.mocked(spawn)
      .mockResolvedValueOnce({ stdout: 'v1.0.0', stderr: '' } as any)   // 1. `checkLocizeCliExists` succeeds
      .mockRejectedValueOnce(authError)                                 // 2. First `sync` call fails
      .mockResolvedValueOnce({ stdout: 'Success!', stderr: '' } as any) // 3. Second `sync` call (retry) succeeds

    vi.mocked(prompt).mockResolvedValue({
      projectId: 'new-project-id',
      apiKey: 'new-api-key',
      version: 'latest',
      save: false,
    })

    await runLocizeSync(mockConfig)

    expect(spawn).toHaveBeenCalledTimes(3)

    const secondCallArgs = vi.mocked(spawn).mock.calls[2][1]
    expect(secondCallArgs).toContain('new-project-id')
    expect(secondCallArgs).toContain('new-api-key')
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('keeps the other locize settings of the config when it retries with new credentials', async () => {
    const authError: any = new Error('Auth failed')
    authError.stderr = 'missing required argument'
    vi.mocked(spawn)
      .mockResolvedValueOnce({ stdout: 'v1.0.0', stderr: '' } as any)
      .mockRejectedValueOnce(authError)
      .mockResolvedValueOnce({ stdout: 'Success!', stderr: '' } as any)
    vi.mocked(prompt).mockResolvedValue({ projectId: 'new-project-id', apiKey: 'new-api-key', version: 'latest', save: false })
    mockConfig.locize = { ...mockConfig.locize, version: 'production', autoTranslateReview: false, cdnType: 'pro' }
    const { runLocizeMigrate } = await import('../src/locize')

    await runLocizeMigrate(mockConfig)

    const retryArgs = vi.mocked(spawn).mock.calls[2][1] as string[]
    expect(retryArgs).toEqual(expect.arrayContaining(['new-project-id', 'new-api-key']))
    expect(retryArgs[retryArgs.indexOf('--auto-translate-review') + 1]).toBe('false')
    expect(retryArgs).toEqual(expect.arrayContaining(['--cdn-type', 'pro']))
    const questions = vi.mocked(prompt).mock.calls[0][0] as any[]
    expect(questions.find(q => q.name === 'version').default).toBe('production')
  })

  describe('auto-translate passthrough', () => {
    const getSyncArgs = () => {
      const syncCall = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('sync'))
      return syncCall![1] as string[]
    }

    it('forwards --auto-translate true from CLI options', async () => {
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      await runLocizeSync(mockConfig, { autoTranslate: true })
      const args = getSyncArgs()
      const idx = args.findIndex(a => a === '--auto-translate')
      expect(idx).toBeGreaterThan(-1)
      expect(args[idx + 1]).toBe('true')
    })

    it('forwards --auto-translate false when explicitly disabled', async () => {
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      await runLocizeSync(mockConfig, { autoTranslate: 'false' })
      const args = getSyncArgs()
      const idx = args.findIndex(a => a === '--auto-translate')
      expect(idx).toBeGreaterThan(-1)
      expect(args[idx + 1]).toBe('false')
    })

    it('does not forward --auto-translate when omitted', async () => {
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      await runLocizeSync(mockConfig)
      expect(getSyncArgs()).not.toContain('--auto-translate')
    })

    it('reads autoTranslate and autoTranslateReview from config', async () => {
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      mockConfig.locize = { ...mockConfig.locize, autoTranslate: true, autoTranslateReview: true }
      await runLocizeSync(mockConfig)
      const args = getSyncArgs()
      expect(args[args.findIndex(a => a === '--auto-translate') + 1]).toBe('true')
      expect(args[args.findIndex(a => a === '--auto-translate-review') + 1]).toBe('true')
    })

    it('forwards --auto-translate-review as given, for sync and migrate, and nothing when it is left out', async () => {
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      const { runLocizeMigrate } = await import('../src/locize')
      const sentBy = async (run: typeof runLocizeSync, command: string, options?: any) => {
        vi.mocked(spawn).mockClear()
        await run(mockConfig, options)
        const args = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes(command))![1] as string[]
        const idx = args.indexOf('--auto-translate-review')
        return idx < 0 ? undefined : args[idx + 1]
      }
      for (const [run, command] of [[runLocizeSync, 'sync'], [runLocizeMigrate, 'migrate']] as const) {
        expect(await sentBy(run, command)).toBeUndefined()
        expect(await sentBy(run, command, { autoTranslateReview: 'false' })).toBe('false')
        // a wrong value is not turned into false, which would skip the review: locize-cli refuses it
        expect(await sentBy(run, command, { autoTranslateReview: 'yes' })).toBe('yes')
        expect(await sentBy(run, command, { autoTranslateReview: 'true' })).toBe('true')
      }
      mockConfig.locize = { ...mockConfig.locize, autoTranslateReview: false }
      for (const [run, command] of [[runLocizeSync, 'sync'], [runLocizeMigrate, 'migrate']] as const) {
        expect(await sentBy(run, command)).toBe('false')
        expect(await sentBy(run, command, { autoTranslateReview: 'true' })).toBe('true')
      }
    })

    it('does not forward --auto-translate-review for download', async () => {
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      const { runLocizeDownload } = await import('../src/locize')
      mockConfig.locize = { ...mockConfig.locize, autoTranslateReview: true }
      await runLocizeDownload(mockConfig)
      const args = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('download'))![1] as string[]
      expect(args).not.toContain('--auto-translate-review')
    })

    it('CLI option takes precedence over config for autoTranslate', async () => {
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      mockConfig.locize = { ...mockConfig.locize, autoTranslate: true }
      await runLocizeSync(mockConfig, { autoTranslate: 'false' })
      const args = getSyncArgs()
      expect(args[args.findIndex(a => a === '--auto-translate') + 1]).toBe('false')
    })

    it('joins autoTranslateLanguages array into a comma-separated list', async () => {
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      mockConfig.locize = { ...mockConfig.locize, autoTranslateLanguages: ['de', 'fr'] }
      await runLocizeSync(mockConfig)
      const args = getSyncArgs()
      expect(args[args.findIndex(a => a === '--auto-translate-languages') + 1]).toBe('de,fr')
    })
  })

  describe('throwOnError', () => {
    it('throws a LocizeCommandError instead of exiting on command failure', async () => {
      const cmdError: any = new Error('boom')
      cmdError.stderr = 'auto-translation is not enabled for this project'
      vi.mocked(spawn)
        .mockResolvedValueOnce({ stdout: 'v1.0.0', stderr: '' } as any) // version check
        .mockRejectedValueOnce(cmdError)

      await expect(runLocizeSync(mockConfig, { throwOnError: true })).rejects.toThrow(LocizeCommandError)
      expect(exitSpy).not.toHaveBeenCalled()
      expect(prompt).not.toHaveBeenCalled() // no interactive credential retry
    })

    it('exposes stderr on the thrown error', async () => {
      const cmdError: any = new Error('boom')
      cmdError.stderr = 'machine translation not activated'
      vi.mocked(spawn)
        .mockResolvedValueOnce({ stdout: 'v1.0.0', stderr: '' } as any)
        .mockRejectedValueOnce(cmdError)

      try {
        await runLocizeSync(mockConfig, { throwOnError: true })
        expect.unreachable('should have thrown')
      } catch (error: any) {
        expect(error).toBeInstanceOf(LocizeCommandError)
        expect(error.stderr).toContain('machine translation not activated')
      }
    })

    it('throws (not exits) when the locize-cli binary is missing', async () => {
      const error: any = new Error('Not found')
      error.code = 'ENOENT'
      vi.mocked(spawn).mockRejectedValue(error)
      await expect(runLocizeSync(mockConfig, { throwOnError: true })).rejects.toThrow(/locize-cli/)
      expect(exitSpy).not.toHaveBeenCalled()
    })

    it('still exits without throwOnError (standalone command behavior unchanged)', async () => {
      const cmdError: any = new Error('boom')
      cmdError.stderr = 'some other failure'
      vi.mocked(spawn)
        .mockResolvedValueOnce({ stdout: 'v1.0.0', stderr: '' } as any)
        .mockRejectedValueOnce(cmdError)

      await runLocizeSync(mockConfig)
      expect(exitSpy).toHaveBeenCalledWith(1)
    })
  })

  describe('credential resolution', () => {
    const getSyncArgs = () => {
      const syncCall = vi.mocked(spawn).mock.calls.find(c => Array.isArray(c[1]) && (c[1] as string[]).includes('sync'))
      return syncCall![1] as string[]
    }

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('falls back to LOCIZE_PROJECTID / LOCIZE_API_KEY env vars and forwards them as flags', async () => {
      // Explicit flags matter: locize-cli itself prefers a ~/.locize config
      // file over env vars, so a stale ~/.locize would otherwise hijack the run.
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      vi.stubEnv('LOCIZE_PROJECTID', 'env-project-id')
      vi.stubEnv('LOCIZE_API_KEY', 'env-api-key')
      delete mockConfig.locize
      await runLocizeSync(mockConfig)
      const args = getSyncArgs()
      expect(args[args.findIndex(a => a === '--project-id') + 1]).toBe('env-project-id')
      expect(args[args.findIndex(a => a === '--api-key') + 1]).toBe('env-api-key')
    })

    it('config takes precedence over env vars', async () => {
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      vi.stubEnv('LOCIZE_PROJECTID', 'env-project-id')
      await runLocizeSync(mockConfig) // config has projectId: 'test-project-id'
      const args = getSyncArgs()
      expect(args[args.findIndex(a => a === '--project-id') + 1]).toBe('test-project-id')
    })

    it('forwards apiEndpoint from config / LOCIZE_API_ENDPOINT env', async () => {
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      mockConfig.locize = { ...mockConfig.locize, apiEndpoint: 'https://api-dev.locize.app' }
      await runLocizeSync(mockConfig)
      let args = getSyncArgs()
      expect(args[args.findIndex(a => a === '--api-endpoint') + 1]).toBe('https://api-dev.locize.app')

      vi.mocked(spawn).mockClear()
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      delete mockConfig.locize!.apiEndpoint
      vi.stubEnv('LOCIZE_API_ENDPOINT', 'https://api-staging.locize.app')
      await runLocizeSync(mockConfig)
      args = getSyncArgs()
      expect(args[args.findIndex(a => a === '--api-endpoint') + 1]).toBe('https://api-staging.locize.app')
    })

    it('does not forward --api-endpoint when unset', async () => {
      vi.mocked(spawn).mockResolvedValue({ stdout: 'Success!', stderr: '' } as any)
      await runLocizeSync(mockConfig)
      expect(getSyncArgs()).not.toContain('--api-endpoint')
    })
  })

  describe('maskApiKey', () => {
    it('masks legacy UUID keys keeping the first and last 3 characters', () => {
      const key = '181f1234-abcd-ef01-2345-67890b9420f1'
      const masked = maskApiKey(key)
      expect(masked.startsWith('181')).toBe(true)
      expect(masked.endsWith('0f1')).toBe(true)
      expect(masked).toHaveLength(key.length)
      // everything between is masked except the dashes
      expect(masked.slice(3, -3)).toMatch(/^[*-]+$/)
    })

    it('masks lz_pat_ tokens keeping the prefix + 4 chars and the last 4', () => {
      const masked = maskApiKey('lz_pat_4xK9mNqR2vBpW7tHsL3cYdE8fUjAoZ1i')
      expect(masked.startsWith('lz_pat_4xK9')).toBe(true)
      expect(masked.endsWith('oZ1i')).toBe(true)
      expect(masked.slice(11, -4)).toMatch(/^\*+$/)
      expect(masked).toHaveLength('lz_pat_4xK9mNqR2vBpW7tHsL3cYdE8fUjAoZ1i'.length)
    })

    it('masks lz_api_ tokens the same way', () => {
      const masked = maskApiKey('lz_api_4xK9mNqR2vBpW7tHsL3cYdE8fUjAoZ1i')
      expect(masked.startsWith('lz_api_4xK9')).toBe(true)
      expect(masked.endsWith('oZ1i')).toBe(true)
      expect(masked.slice(11, -4)).toMatch(/^\*+$/)
    })

    it('returns very short non-prefixed values unchanged', () => {
      expect(maskApiKey('abc123')).toBe('abc123')
      expect(maskApiKey('')).toBe('')
    })
  })
})
