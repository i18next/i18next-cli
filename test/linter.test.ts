/* eslint-disable no-template-curly-in-string */
import { vol } from 'memfs'
import { resolve } from 'node:path'
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Linter, runLinter, runLinterCli } from '../src/linter'
import type { I18nextToolkitConfig } from '../src/index'

// --- MOCKS ---
vi.mock('fs/promises', async () => {
  const memfs = await vi.importActual<typeof import('memfs')>('memfs')
  return memfs.fs.promises
})
vi.mock('glob', () => ({ glob: vi.fn() }))
// --- END MOCKS ---

const mockConfig: I18nextToolkitConfig = {
  locales: ['en'],
  extract: {
    input: ['src/**/*.tsx'],
    output: '', // Not used by linter
    transComponents: ['Trans'],
  },
}

describe('Linter (core logic)', () => {
  beforeEach(async () => {
    vol.reset()
    vi.clearAllMocks()

    const { glob } = await import('glob')
    ;(glob as any).mockResolvedValue(['/src/App.tsx'])
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('should find no issues in a clean file', async () => {
    const sampleCode = `
      import { Trans } from 'react-i18next';
      const text = t('myKey');
      const el = <Trans>No hardcoded text here</Trans>;
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should not flag parameters as unused when t() is called with a translation key', async () => {
    // This test reproduces issue #165
    const sampleCode = `
      // Should NOT be flagged: translation key, not a string literal
      t("greeting", { name: "hello" })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)
    console.log(JSON.stringify(result, null, 2))
    // Should not report any issues
    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should detect a hardcoded string in a JSX element', async () => {
    const sampleCode = '<p>This is a hardcoded string.</p>'
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 1 potential issues')
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('This is a hardcoded string.')
    expect(result.files['/src/App.tsx'][0].type).toBe('hardcoded')
  })

  it('should detect a hardcoded string in a JSX attribute', async () => {
    const sampleCode = '<img alt="A hardcoded alt text" />'
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 1 potential issues')
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('A hardcoded alt text')
  })

  it('should ignore text inside a Trans component', async () => {
    const sampleCode = '<Trans>This text is a key and should be ignored</Trans>'
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should respect custom ignoredAttributes from config', async () => {
    // This config tells the linter to also ignore the 'data-testid' attribute
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
      },
      lint: {
        ignoredAttributes: ['data-testid'],
      },
    }

    const sampleCode = `
      <div>
        <p title="A hardcoded title" />
        <span data-testid="a-test-id" />
      </div>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 1 potential issues')
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('A hardcoded title')
    // Should NOT include data-testid
    expect(result.files['/src/App.tsx'].some(issue => issue.text.includes('a-test-id'))).toBe(false)
  })

  it('should handle a complex component with mixed valid and invalid strings', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
      },
      lint: {
        acceptedTags: [],
        acceptedAttributes: [],
        ignoredAttributes: ['data-testid'], // Add custom rule for this test
      },
    }

    const sampleCode = `
      import { Trans } from 'react-i18next';
      function ComplexComponent() {
        return (
          <div className="container">
            <h1>A hardcoded title</h1>
            <input
              type="text"
              placeholder="Your placeholder here"
              data-testid="user-input"
            />
            <p>123</p>
            <Trans i18nKey="trans.key">
              This text is <strong>valid</strong> and should be ignored.
            </Trans>
          </div>
        );
      }
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 2 potential issues')
    expect(result.files['/src/App.tsx']).toHaveLength(2)

    const texts = result.files['/src/App.tsx'].map(issue => issue.text)
    expect(texts).toContain('A hardcoded title')
    expect(texts).toContain('Your placeholder here')

    // Should NOT include these
    expect(texts.some(text => text.includes('container'))).toBe(false)
    expect(texts.some(text => text.includes('user-input'))).toBe(false)
    expect(texts.some(text => text === '123')).toBe(false)
    expect(texts.some(text => text.includes('This text is'))).toBe(false)
  })

  it('should report correct line numbers for issues', async () => {
    // Define the code as an array of strings and join with newlines.
    // This creates a "clean" string without ambiguous leading/trailing whitespace
    // from a template literal, ensuring the parser's byte offsets are accurate.
    const sampleCode = [
      '// Line 1',
      'function MyComponent() {', // Line 2
      '  return (', // Line 3
      '    <div>A string on line 4</div>', // Line 4
      '  );', // Line 5
      '}', // Line 6
      'const el = <p title="An attribute on line 7"></p>;', // Line 7
    ].join('\n')

    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 2 potential issues')
    expect(result.files['/src/App.tsx']).toHaveLength(2)

    const issues = result.files['/src/App.tsx']
    expect(issues[0].line).toBe(4)
    expect(issues[0].text).toBe('A string on line 4')
    expect(issues[1].line).toBe(7)
    expect(issues[1].text).toBe('An attribute on line 7')
  })

  it('should respect custom ignoredTags from config', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
      },
      lint: {
        ignoredTags: ['blockquote'], // Tell the linter to ignore content inside <blockquote>
      }
    }

    const sampleCode = `
      <div>
        <p>This should be flagged.</p>
        <blockquote>This text should be ignored.</blockquote>
      </div>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 1 potential issues')
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('This should be flagged.')
    // Should NOT include blockquote text
    expect(result.files['/src/App.tsx'].some(issue => issue.text.includes('This text should be ignored'))).toBe(false)
  })

  it('should not crash on TypeScript code with decorators', async () => {
    const sampleCodeWithDecorators = `
      import { InjectManager, MedusaContext, MedusaService } from "@medusajs/framework/utils"

      export default class WishlistModuleService extends MedusaService({
        Wishlist: {},
        WishlistItem: {}
      }) {
        @InjectManager()
        async getWishlistsOfVariants(
          variantIds: string[],
          @MedusaContext() context: any = {}
        ): Promise<number> {
          // This code contains no hardcoded strings
          return 123;
        }
      }
    `

    const { glob } = await import('glob');
    // Override the default glob mock to return our specific test file.
    (glob as any).mockResolvedValue(['/src/decorator-service.ts'])

    vol.fromJSON({ '/src/decorator-service.ts': sampleCodeWithDecorators })

    const result = await runLinter(mockConfig)

    // Assert that the linter completes successfully and does not fail.
    // This proves the parser did not crash.
    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should ignore files specified in the "ignore" option during linting', async () => {
    // Setup: Create two files with hardcoded strings. One should be ignored.
    vol.fromJSON({
      '/src/App.tsx': '<p>A valid hardcoded string</p>',
      '/src/legacy/ignored.tsx': '<h1>An ignored hardcoded string</h1>',
    })

    // Mock glob to respect the ignore pattern
    const { glob } = await import('glob')
    vi.mocked(glob).mockImplementation(async (pattern, options) => {
      if ((options?.ignore as string[]).includes('src/legacy/**')) {
        return ['/src/App.tsx'] // Simulate glob filtering
      }
      return ['/src/App.tsx', '/src/legacy/ignored.tsx']
    })

    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.{ts,tsx}'],
        // Ignore all files in the 'legacy' directory
        ignore: ['src/legacy/**'],
      },
    }

    const result = await runLinter(config)

    // It should only find 1 issue (from App.tsx), not 2.
    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 1 potential issues')
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('A valid hardcoded string')
    // The ignored file should not be in the results
    expect(result.files['/src/legacy/ignored.tsx']).toBeUndefined()
  })

  it('should not flag spread operators in regular JavaScript code', async () => {
    const sampleCode = `
      const varovani = [1, 2, 3];
      const sorted = [...varovani]
        .sort((a, b) => a - b);

      const obj = { ...someObject };
      const combined = [...array1, ...array2];
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should not flag three dots when used as JSX text or attributes, but flag other strings', async () => {
    // This code contains "..." which should be ignored, and "Loading" which should be flagged.
    const sampleCode = `
      function Component() {
        return (
          <div>
            <button>...</button>
            <span title="...">Loading</span>
          </div>
        );
      }
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 1 potential issues')
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('Loading')
    expect(result.files['/src/App.tsx'][0].line).toBe(6)
    // Should NOT include "..."
    expect(result.files['/src/App.tsx'].some(issue => issue.text === '...')).toBe(false)
  })

  it('should ignore self-closing tags listed in ignoredTags (e.g. <path />)', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
      },
      lint: {
        ignoredTags: ['svg', 'path'],
      },
    }

    const sampleCode = `
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="block"
      >
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M2 12C2 6.47715 6.47715 2 12 2"
          fill="currentColor"
        />
      </svg>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should emit progress events during linting', async () => {
    const sampleCode = '<p>Test string</p>'
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const linter = new Linter(mockConfig)
    const progressEvents: string[] = []

    linter.on('progress', (event) => {
      progressEvents.push(event.message)
    })

    await linter.run()

    expect(progressEvents).toContain('Finding source files to analyze...')
    expect(progressEvents.some(msg => msg.includes('Analyzing'))).toBe(true)
  })

  it('should emit done event with results', async () => {
    const sampleCode = '<p>Hardcoded text</p>'
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const linter = new Linter(mockConfig)
    let doneEvent: any = null

    linter.on('done', (event) => {
      doneEvent = event
    })

    await linter.run()

    expect(doneEvent).not.toBeNull()
    expect(doneEvent.success).toBe(false)
    expect(doneEvent.message).toContain('Linter found 1 potential issues')
    expect(doneEvent.files['/src/App.tsx']).toHaveLength(1)
  })

  it('should emit error event and throw on failures', async () => {
    const { glob } = await import('glob')
    // Simulate glob throwing an error
    vi.mocked(glob).mockRejectedValue(new Error('Glob failed'))

    const linter = new Linter(mockConfig)
    let errorEvent: Error | null = null

    linter.on('error', (error) => {
      errorEvent = error
    })

    await expect(linter.run()).rejects.toThrow('Linter failed to run: Glob failed')
    expect(errorEvent).not.toBeNull()
    expect((errorEvent as unknown as Error).message).toContain('Linter failed to run: Glob failed')
  })

  it('should not crash on TypeScript angle-bracket assertions in .ts files', async () => {
    const { glob } = await import('glob')
    // Return a .ts file to ensure parser picks non-TSX mode
    ;(glob as any).mockResolvedValue(['/src/angle-assertions.ts'])

    const sampleWithAngleAssertions = `
      type ExampleType = { key: string }

      function getValues(): ExampleType[] {
        return [{ key: 'value' }]
      }

      function getValue(): ExampleType {
        return { key: 'value' }
      }

      // Angle-bracket type assertions that used to break parsing when treated as TSX
      const multipleValues = <ExampleType[]>getValues()
      const singleValue = <ExampleType>getValue()

      // Ensure linter still completes (no hardcoded strings to flag)
    `

    vol.fromJSON({ '/src/angle-assertions.ts': sampleWithAngleAssertions })

    const result = await runLinter(mockConfig)

    // Should complete successfully and not throw due to parsing error
    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
  })

  it('should parse JSX in .ts files via TSX fallback and report issues (no throw)', async () => {
    const { glob } = await import('glob')
    ;(glob as any).mockResolvedValue(['/src/tsx-in-ts.ts'])

    const sampleWithJsxInTs = `
      import { QueryClientProvider } from '@tanstack/react-query'
      const queryClient = {}

      function App() {
        return (
          // Managing server side data FetchTokenConfig, caching and mutations via React Query.
          <QueryClientProvider client={queryClient}>
            {/* Intentionally simple JSX inside a .ts file to reproduce previous parser error */}
            <div>Should not crash</div>
          </QueryClientProvider>
        )
      }
    `

    vol.fromJSON({ '/src/tsx-in-ts.ts': sampleWithJsxInTs })

    const linter = new Linter(mockConfig)
    let errorEvent: Error | null = null
    const progressEvents: string[] = []
    linter.on('error', (err) => { errorEvent = err })
    linter.on('progress', (e) => { progressEvents.push(e.message) })

    const result = await linter.run()

    // No global error should be emitted (fallback handled parsing)
    expect(errorEvent).toBeNull()
    // Fallback parse should have been announced
    expect(progressEvents.some(msg => msg.includes('TSX fallback') || msg.includes('Parsed /src/tsx-in-ts.ts using TSX fallback'))).toBe(true)

    // Linter should return results and report the hardcoded string found inside the .ts file
    expect(result).toBeDefined()
    expect(result.success).toBe(false)
    expect(result.files['/src/tsx-in-ts.ts']).toBeDefined()
    expect(result.files['/src/tsx-in-ts.ts'][0].text).toBe('Should not crash')
  })

  it('should handle identical JSX fine when file extension is .tsx', async () => {
    const { glob } = await import('glob')
    ;(glob as any).mockResolvedValue(['/src/App.tsx'])

    const sampleTsx = `
      import { QueryClientProvider } from '@tanstack/react-query'
      const queryClient = {}

      export default function App() {
        return (
          <QueryClientProvider client={queryClient}>
            <div>Hardcoded string in TSX</div>
          </QueryClientProvider>
        )
      }
    `

    vol.fromJSON({ '/src/App.tsx': sampleTsx })

    const result = await runLinter(mockConfig)

    // Linter should complete (may flag the hardcoded string), but should not crash.
    expect(result).toBeDefined()
    // If it flags the hardcoded string the run is considered a successful run with findings (success=false).
    expect(typeof result.success).toBe('boolean')
  })

  it('should respect acceptedAttributes from config (opt-in attribute linting)', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
      },
      lint: {
        acceptedTags: [],
        // Only these attributes should be linted; everything else ignored.
        acceptedAttributes: ['alt', 'title'],
      },
    }

    const sampleCode = `
      <div>
        <img alt="An accepted alt text" title="Should also be accepted" data-testid="x" />
      </div>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 2 potential issues')
    expect(result.files['/src/App.tsx']).toHaveLength(2)

    const texts = result.files['/src/App.tsx'].map(i => i.text)
    expect(texts).toContain('An accepted alt text')
    expect(texts).toContain('Should also be accepted')
    // data-testid should NOT be flagged (assert exact value absence)
    expect(texts.some(t => t === 'x')).toBe(false)
  })

  it('should respect acceptedTags from config (opt-in tag linting)', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
      },
      lint: {
        // Only content inside <p> should be linted; other tags ignored.
        acceptedTags: ['p'],
      },
    }

    const sampleCode = `
      <div>
        <p>This should be flagged.</p>
        <span>This should NOT be flagged.</span>
      </div>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 1 potential issues')
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('This should be flagged.')
    // Ensure span text was not reported
    expect(result.files['/src/App.tsx'].some(issue => issue.text.includes('NOT be flagged'))).toBe(false)
  })

  it('acceptedAttributes entries with a * are patterns matched against the attribute name as written', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract },
      lint: {
        acceptedTags: 'all',
        acceptedAttributes: ['*Label', '*Text', 'TITLE'],
      },
    }

    const sampleCode = `
      <Form>
        <Field applyButtonLabel="Apply the filter" helperText="Helper words here" title="A plain name in another case" />
        <Field context="not user facing text" label="lower case suffix does not match" data-testid="some-id" />
      </Form>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    const texts = result.files['/src/App.tsx'].map(i => i.text)
    expect(texts.sort()).toEqual(['A plain name in another case', 'Apply the filter', 'Helper words here'])
  })

  it('ignoredAttributes entries with a * are patterns, a plain name stays case-insensitive', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract },
      lint: {
        acceptedAttributes: [],
        ignoredAttributes: ['data-*', 'TITLE'],
      },
    }

    const sampleCode = `
      <div>
        <p data-testid="a-test-id" data-foo="some foo value" title="A hardcoded title" subtitle="A hardcoded subtitle" />
      </div>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    expect(result.files['/src/App.tsx'].map(i => i.text)).toEqual(['A hardcoded subtitle'])
  })

  it('acceptedAttributes should override ignoredAttributes (opt-in wins over ignore for attrs)', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract },
      lint: {
        acceptedTags: [],
        acceptedAttributes: ['alt'],
        ignoredAttributes: ['alt', 'data-testid'],
      },
    }

    const sampleCode = '<img alt="Explicitly accepted even though ignored" data-testid="should-not-flag" />'
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    // alt should be reported because acceptedAttributes takes precedence for attributes
    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('Explicitly accepted even though ignored')
  })

  it('ignoredTags should override acceptedTags (explicit ignore wins for tags)', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract },
      lint: {
        acceptedTags: ['p'],
        ignoredTags: ['p'],
      },
    }

    const sampleCode = `
      <div>
        <p>This should NOT be flagged because it is explicitly ignored</p>
      </div>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    // p was both accepted and ignored; ignoredTags should cause it to be skipped
    expect(result.success).toBe(true)
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('acceptedTags + ignoredTags: accept a set of tags but ignore nested technical tags (ignored wins)', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract },
      lint: {
        acceptedTags: ['div', 'p'],
        ignoredTags: ['code'], // content inside <code> must always be ignored
      },
    }

    const sampleCode = `
      <div>
        <p>Should be flagged</p>
        <code>
          <p>Should NOT be flagged (inside ignored tag)</p>
          Should also not be flagged.
        </code>
      </div>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('Should be flagged')
  })

  it('acceptedTags + acceptedAttributes: only lint attributes on accepted tags and only the accepted attributes', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract },
      lint: {
        acceptedTags: ['p'],
        acceptedAttributes: ['title'],
      },
    }

    const sampleCode = `
      <div>
        <p title="Flagged title">Text</p>
        <span title="Also flagged title">Span</span>
      </div>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    expect(result.success).toBe(false)
    // Only the p@title and the p text should be reported; span title is outside acceptedTags
    expect(result.files['/src/App.tsx']).toHaveLength(2)
    expect(result.files['/src/App.tsx'][0].text).toBe('Flagged title')
    expect(result.files['/src/App.tsx'][1].text).toBe('Text')
  })

  it("acceptedTags: 'all' should lint text and accepted attributes in every tag, including custom components", async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract },
      lint: {
        acceptedTags: 'all',
        acceptedAttributes: ['title'],
      },
    }

    const sampleCode = `
      <MyCustomComponent title="Custom title">
        Custom component text
        <code>ignored technical text</code>
      </MyCustomComponent>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    expect(result.success).toBe(false)
    // Custom component's title attribute and text are reported; ignoredTags (code) still win
    expect(result.files['/src/App.tsx']).toHaveLength(2)
    expect(result.files['/src/App.tsx'][0].text).toBe('Custom title')
    expect(result.files['/src/App.tsx'][1].text).toBe('Custom component text')
  })

  it('ignoredTags should override acceptedAttributes (being inside an ignored tag prevents reporting even for accepted attrs)', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract },
      lint: {
        acceptedAttributes: ['title'],
        ignoredTags: ['button'],
      },
    }

    const sampleCode = `
      <div>
        <button title="Ignored because parent tag is ignored">
          <div title="Also ignored because ancestor is an ignored tag"></div>
        </button>
      </div>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    // Nothing should be reported because the attributes are inside an ignored tag
    expect(result.success).toBe(true)
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('acceptedTags should allow inner accepted tags to be linted even when outer wrappers are not accepted (nearest ancestor rule)', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract },
      lint: {
        acceptedTags: ['p'],
      },
    }

    const sampleCode = `
      <section>
        <div>
          <p>This inner paragraph should be flagged despite outer wrappers</p>
        </div>
      </section>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(customConfig)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('This inner paragraph should be flagged despite outer wrappers')
  })

  it('defaults: recommendedAcceptedAttributes are applied when no acceptedAttributes provided', async () => {
    const sampleCode = `
      <div>
        <img alt="Alt default text" title="Default title text" />
      </div>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(false)
    // Both alt and title are in the recommended attribute whitelist and should be reported
    expect(result.files['/src/App.tsx']).toHaveLength(2)
    const texts = result.files['/src/App.tsx'].map(i => i.text)
    expect(texts).toContain('Alt default text')
    expect(texts).toContain('Default title text')
  })

  it('per-element acceptedAttributes (object form in extract) decide which props hold text on which element', async () => {
    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        // `label` is a button's text but a chart's data key
        acceptedAttributes: { '*': ['!label'], Button: ['label'], PageTitle: ['heading'], 'Select.Option': ['HINT'] },
      },
      lint: { acceptedTags: 'all' },
    }
    const sampleCode = `
      import { PageTitle as PT, Select as S } from './ui'
      const el = (
        <div>
          <PT heading="Welcome to the dashboard" />
          <Chart label="revenue by month" title="Revenue by month" />
          <Button label="Save changes" />
          <S.Option hint="Pick a region" />
          <Option hint="Not text here" />
        </div>
      )
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const texts = (await runLinter(customConfig)).files['/src/App.tsx'].map(i => i.text)
    expect(texts.sort()).toEqual(['Pick a region', 'Revenue by month', 'Save changes', 'Welcome to the dashboard'])

    // lint.acceptedAttributes still overrides extract.acceptedAttributes
    const lintOnly = await runLinter({ ...customConfig, lint: { acceptedTags: 'all', acceptedAttributes: ['label'] } })
    expect(lintOnly.files['/src/App.tsx'].map(i => i.text).sort()).toEqual(['Save changes', 'revenue by month'])

    // attribute-only mode (acceptedTags: []) also works with the object form: JSX text is left out
    vol.fromJSON({ '/src/App.tsx': '<Button label="Save changes">Some button text</Button>' })
    const attributesOnly = await runLinter({ ...customConfig, lint: { acceptedTags: [] } })
    expect(attributesOnly.files['/src/App.tsx'].map(i => i.text)).toEqual(['Save changes'])
  })

  it('defaults: recommendedAcceptedTags are respected but default ignoredTags still win (code is ignored)', async () => {
    const sampleCode = `
      <div>
        <p>Flagged by default list</p>
        <code>Should NOT be flagged even if in recommended list</code>
      </div>
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('Flagged by default list')
    // Ensure code content was not reported
    expect(result.files['/src/App.tsx'].some(issue => issue.text.includes('Should NOT be flagged'))).toBe(false)
  })

  it('complex scenario: recommended defaults flag correct texts and attributes, while ignored tags/components are skipped', async () => {
    const sampleCode = `
      import { Trans } from 'react-i18next';

      export default function App () {
        return (
          <>
            <main>Welcome to My App</main>

            <img alt="Site logo" title="Logo" data-testid="img1" />

            <p>
              <span>Nested text</span> and more
            </p>

            <code>
              <p>Code snippet</p>
              Some internal code comment
            </code>

            <button aria-label="Submit form">Sbm</button>

            <div className="container" title="Div title">
              Inner div
            </div>

            <Trans>
              Don't flag this <strong>either</strong>
            </Trans>
          </>
        );
      }
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)
    // Expect findings from recommended tag/attribute defaults; Trans and code should be ignored.
    expect(result.success).toBe(false)
    const issues = result.files['/src/App.tsx']
    expect(issues).toHaveLength(9)

    const texts = issues.map(i => i.text)
    expect(texts).toContain('Welcome to My App')
    expect(texts).toContain('Site logo')       // img@alt
    expect(texts).toContain('Logo')            // img@title
    expect(texts).toContain('Nested text')     // span text
    expect(texts).toContain('and more')        // tail text in p
    expect(texts).toContain('Submit form')     // button@aria-label
    expect(texts).toContain('Sbm')             // button inner text
    expect(texts).toContain('Div title')       // div@title
    expect(texts).toContain('Inner div')       // div inner text

    // Ensure ignored content is not reported
    expect(texts.some(t => t.includes('Code snippet'))).toBe(false)
    expect(texts.some(t => t.includes("Don't flag this"))).toBe(false)
  })

  it.for([['.js'], ['.mjs']])('should detect hardcoded strings in JSX inside %s files', async ([ext]) => {
    const filename = `/src/App${ext}`
    const sampleCode = `
      import React from 'react';
      export default function App() {
        return (
          <div>
            <h1>This is a hardcoded heading</h1>
            <p title="Hardcoded attribute">Some paragraph</p>
          </div>
        );
      }
    `
    vol.fromJSON({ [filename]: sampleCode })

    const { glob } = await import('glob')
    ;(glob as any).mockResolvedValue([filename])

    const config: I18nextToolkitConfig = {
      locales: ['en'],
      extract: {
        input: [`src/**/*${ext}`],
        output: '',
        transComponents: ['Trans'],
      },
    }

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 3 potential issues')
    expect(result.files[filename]).toHaveLength(3)
    const texts = result.files[filename].map(issue => issue.text)
    expect(texts).toContain('This is a hardcoded heading')
    expect(texts).toContain('Hardcoded attribute')
    expect(texts).toContain('Some paragraph')
  })

  it('should ignore files specified in lint.ignore (in addition to extract.ignore)', async () => {
    // Setup: Create three files, two should be ignored by linter.
    vol.fromJSON({
      '/src/App.tsx': '<p>Should be flagged</p>',
      '/src/admin/ignored.tsx': '<h1>Should NOT be flagged (admin)</h1>',
      '/src/legacy/ignored.tsx': '<h2>Should NOT be flagged (legacy)</h2>',
    })

    // Mock glob to return all files, but simulate ignore filtering
    const { glob } = await import('glob')
    vi.mocked(glob).mockImplementation(async (pattern, options) => {
      const ignore = options?.ignore ?? []
      // Normalize ignore to an array of strings for consistent processing
      const ignoreList = Array.isArray(ignore) ? ignore : (typeof ignore === 'string' ? [ignore] : [])
      // Simulate glob filtering by removing ignored files
      const files = ['/src/App.tsx', '/src/admin/ignored.tsx', '/src/legacy/ignored.tsx']
      return files.filter(f =>
        !ignoreList.some((pattern: string) =>
          (pattern === 'src/admin/**' && f.startsWith('/src/admin/')) ||
          (pattern === 'src/legacy/**' && f.startsWith('/src/legacy/'))
        )
      )
    })

    const config: I18nextToolkitConfig = {
      locales: ['en'],
      extract: {
        input: ['src/**/*.{ts,tsx}'],
        output: '',
        ignore: ['src/legacy/**'],
        transComponents: ['Trans'],
      },
      lint: {
        ignore: ['src/admin/**'],
      },
    }

    const result = await runLinter(config)

    // Only /src/App.tsx should be linted
    expect(result.success).toBe(false)
    expect(Object.keys(result.files)).toEqual(['/src/App.tsx'])
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('Should be flagged')
    // Ignored files should not appear in results
    expect(result.files['/src/admin/ignored.tsx']).toBeUndefined()
    expect(result.files['/src/legacy/ignored.tsx']).toBeUndefined()
  })

  it('should detect interpolation parameter errors in t() calls', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {
        // checkInterpolationParams: true,
      },
    }
    const sampleCode = `
      // Missing parameter 'name', extra parameter 'name2'
      const msg = t("Hello {{name}}!", { name2: "Seven" })
      // Correct usage
      const msg2 = t("Hello {{name}}!", { name: "Seven" })
      // Extra parameter 'unused'
      const msg3 = t("Hi!", { unused: "foo" })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    expect(result.message).toContain('Linter found 2 potential issues')
    expect(result.files['/src/App.tsx']).toHaveLength(2)
    const texts = result.files['/src/App.tsx'].map(issue => issue.text)
    expect(texts).toContain('Interpolation parameter "name" was not provided')
    expect(texts).toContain('Parameter "name2" is not used in translation string')
  })

  it('should not produce false positives for shorthand properties in t() calls (issue #178)', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    // Shorthand properties like { hours, minutes } should be recognized as provided params
    const sampleCode = [
      'import { useMemo } from "react"',
      'import { useTranslation } from "react-i18next"',
      '',
      'const DaySegment = () => {',
      '  const { t } = useTranslation()',
      '',
      '  const summedBreakTimeInMinutes = 10',
      '',
      '  const formattedBreakHours = useMemo(() => {',
      '    const hours = Math.floor(summedBreakTimeInMinutes / 60)',
      '    const minutes = summedBreakTimeInMinutes % 60',
      '',
      '    return t("{{hours}}H {{minutes}}M", { hours, minutes })',
      '  }, [summedBreakTimeInMinutes])',
      '',
      '  return <section>{formattedBreakHours}</section>',
      '}',
      '',
      'export default DaySegment',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    // Should NOT report any interpolation errors - hours and minutes are provided via shorthand
    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should report correct line numbers for interpolation parameter errors (issue #178)', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    const sampleCode = [
      '// Line 1',
      'const a = "foo"',
      'const msg = t("Hello {{name}}!", { name2: "Seven" })',
      'const b = "bar"',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(2)
    const issues = result.files['/src/App.tsx']
    // Both issues originate from the t() call on line 3, not the last line
    expect(issues[0].line).toBe(3)
    expect(issues[1].line).toBe(3)
  })

  it('should distinguish interpolation errors from hardcoded string issues (issue #178)', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    const sampleCode = [
      'const msg = t("Hello {{name}}!", { name2: "Seven" })',
      'const el = <p>Hardcoded text</p>',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(3)
    const issues = result.files['/src/App.tsx']
    // Interpolation issues should have type 'interpolation'
    const interpolationIssues = issues.filter(i => i.type === 'interpolation')
    const hardcodedIssues = issues.filter(i => !i.type || i.type === 'hardcoded')
    expect(interpolationIssues).toHaveLength(2)
    expect(hardcodedIssues).toHaveLength(1)
    expect(hardcodedIssues[0].text).toBe('Hardcoded text')
  })

  it('should handle mixed shorthand and key-value properties in t() calls', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    const sampleCode = `
      const name = "World"
      const msg = t("{{greeting}}, {{name}}!", { greeting: "Hello", name })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    // Both params are provided (greeting via key-value, name via shorthand)
    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
  })

  it('should not produce false positives for nested object interpolation like {{obj.prop}}', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    // i18next supports passing objects and accessing nested properties via dot notation
    const sampleCode = `
      const fieldDef = { maxDecimals: 2 }
      const msg = t("{{fieldName}} cannot have more than {{fieldDef.maxDecimals}} decimal places", {
        fieldName,
        fieldDef,
      })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    // Should NOT report any interpolation errors
    // fieldName is provided via shorthand, fieldDef.maxDecimals is satisfied by the fieldDef object
    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should not produce false positives for nested object interpolation with key-value syntax', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    // Same pattern but with key-value syntax: { author: authorObj }
    const sampleCode = `
      const authorObj = { name: 'Jan', github: 'jamuhl' }
      const msg = t("I am {{author.name}}", { author: authorObj })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should still report errors for genuinely missing root-level interpolation params with nested keys', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    // author.name is used in the string but 'author' is NOT provided as a parameter
    const sampleCode = `
      const msg = t("I am {{author.name}}", { user: someObj })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(2)
    const texts = result.files['/src/App.tsx'].map(issue => issue.text)
    expect(texts).toContain('Interpolation parameter "author.name" was not provided')
    expect(texts).toContain('Parameter "user" is not used in translation string')
  })

  it('should handle mix of simple and nested interpolation keys correctly', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    // Mix: {{name}} (simple) + {{config.timeout}} (nested) + missing {{missing}}
    const sampleCode = `
      const msg = t("Hello {{name}}, timeout is {{config.timeout}}, and {{missing}}", { name: "World", config: opts })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    const texts = result.files['/src/App.tsx'].map(issue => issue.text)
    // 'name' is provided, 'config.timeout' is satisfied by 'config', but 'missing' is not provided
    expect(texts).toContain('Interpolation parameter "missing" was not provided')
    // 'name' and 'config' should NOT be flagged as unused
    expect(texts).not.toContain('Parameter "name" is not used in translation string')
    expect(texts).not.toContain('Parameter "config" is not used in translation string')
  })

  it('should not flag i18next reserved option keys (defaultValue, count, context, etc.) as unused parameters', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    // Natural language key with {{count}} plus defaultValue plural variants
    const sampleCode = `
      t("Delete {{count}} observations?", {
        count: observations.length,
        defaultValue: "Delete {{count}} observations?",
        defaultValue_one: "Delete {{count}} observation?",
        defaultValue_many: "Delete {{count}} observations?",
        defaultValue_other: "Delete {{count}} observations?",
      })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    // count is used in the string, and defaultValue/defaultValue_* are i18next options — nothing to flag
    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should not flag context, ns, lng, ordinal, and other i18next t() options as unused', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    const sampleCode = `
      t("You have {{count}} items", {
        count: 5,
        context: "cart",
        ns: "shop",
        lng: "en",
        ordinal: true,
        returnObjects: false,
        defaultValue: "You have {{count}} items",
      })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should not flag formatParams, the per-value options of a formatter, as unused (#323)', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    const sampleCode = `
      t("{{val, datetime}}", {
        val: new Date(),
        formatParams: { val: { month: 'long', year: 'numeric' } },
      })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should still flag genuinely unused params even when i18next options are present', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }
    const sampleCode = `
      t("Hello {{name}}", {
        name: "World",
        defaultValue: "Hello {{name}}",
        bogus: "should be flagged",
      })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('Parameter "bogus" is not used in translation string')
  })

  it('should detect interpolation errors when key and JSON value differ (value has interpolation, key does not)', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
        output: 'locales/{{language}}.json',
      },
      lint: {},
    }

    // The translation key is "ABC" (no interpolation markers),
    // but the JSON value is "hello {{name}}" (requires {{name}}).
    // The linter must resolve the key against the translation file and
    // check the *value*, not the key string.
    vol.fromJSON({
      '/src/App.tsx': [
        'import { useTranslation } from "react-i18next"',
        'function MyComponent() {',
        '  const { t } = useTranslation()',
        '  t("ABC", { A: "abc" })',  // line 4: wrong param, missing {{name}}
        '  t("ABC")',                 // line 5: missing {{name}}
        '}',
      ].join('\n'),
      [resolve(process.cwd(), 'locales/en.json')]: JSON.stringify({ ABC: 'hello {{name}}' }),
    })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    const issues = result.files['/src/App.tsx']
    expect(issues).toBeDefined()

    const texts = issues.map(i => i.text)

    // Line 4: "name" is missing, "A" is unused
    expect(texts).toContain('Interpolation parameter "name" was not provided')
    expect(texts).toContain('Parameter "A" is not used in translation string')

    // Line 5: "name" is missing (no params passed at all)
    // There should be two separate "name was not provided" errors (one per call site)
    expect(issues.filter(i => i.text === 'Interpolation parameter "name" was not provided')).toHaveLength(2)
  })

  it('should report correct line numbers for duplicate t() calls with interpolation errors', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }

    // Three identical t() calls, each on its own line.
    // Each should report its own correct line number, not all pointing to line 5.
    const sampleCode = [
      'import { useTranslation } from "react-i18next"',  // line 1
      'function MyComponent() {',                          // line 2
      '  const { t } = useTranslation()',                 // line 3
      '  t("Hello {{name}}")',                            // line 4
      '  t("Hello {{name}}")',                            // line 5
      '  t("Hello {{name}}")',                            // line 6
      '}',                                                // line 7
    ].join('\n')

    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    const issues = result.files['/src/App.tsx']
    expect(issues).toBeDefined()
    expect(issues).toHaveLength(3)

    const lines = issues.map(i => i.line).sort((a, b) => a - b)

    // Each call site must have its own distinct line number
    expect(lines).toEqual([4, 5, 6])
  })

  it('reports interpolation issues on the line of the call, not of an earlier string or comment with the same text (issue #361)', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract, functions: ['t'] },
      lint: {},
    }

    const sampleCode = [
      '// i18next-instrument-ignore-next-line',
      "const label = 'Hello {{name}}' // t('Hello {{name}}') is used below",  // line 2
      "export const a = () => t('Hello {{name}}', { nmae: 'x' })",           // line 3
      '// i18next-instrument-ignore-next-line',
      "export const b = () => t('Hello {{name}}', { other: 'y' })",          // line 5, ignored
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.files['/src/App.tsx'].map(({ text, line }) => ({ text, line }))).toEqual([
      { text: 'Interpolation parameter "name" was not provided', line: 3 },
      { text: 'Parameter "nmae" is not used in translation string', line: 3 },
    ])
  })

  it('should not flag params as unused when using i18next {{param, format}} formatting syntax', async () => {
    // Reproduces issue #202: checkInterpolationParams produces false positives for {{param, format}} syntax
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }

    // All of these are valid i18next formatting syntax and should produce no errors
    const sampleCode = `
      t('Hello {{name, uppercase}}!', { name: 'world' })
      t('Price: {{amount, currency}}', { amount: 42 })
      t('Date: {{date, datetime}}', { date: new Date() })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    // None of the params should be flagged — the ", format" suffix is valid i18next syntax
    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should not produce false positives when t() second argument is a variable (issue #203)', async () => {
    // checkInterpolationParams falsely reports missing params when
    // the options argument is a variable (not an object literal), because the linter cannot
    // statically determine the variable's keys.
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }

    const sampleCode = `
      // opts is a variable — linter cannot know its keys, so should skip the check
      const getWarning = (opts) => t('Use {{FunctionA}} or {{FunctionB}} to handle this case', opts)
      // params passed via a named variable too
      const params = { name: 'world' }
      const msg = t('Hello {{name}}!', params)
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    // Should NOT report any interpolation errors — the params are a variable, not a literal
    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  describe('spread, computed keys and replace (issue #360)', () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract, functions: ['t'] },
      lint: {},
    }
    const lint = async (lines: string[]) => {
      vol.fromJSON({ '/src/App.tsx': lines.join('\n') })
      const result = await runLinter(config)
      return (result.files['/src/App.tsx'] ?? []).map(({ text, line }) => ({ text, line }))
    }

    it('skips the "not provided" check when a spread, a computed key or a non-literal replace can provide any variable', async () => {
      expect(await lint([
        "t('Hello {{name}}', { ...values })",
        "t('Hello {{name}}', { [field]: value })",
        "t('Hello {{name}}', { replace: values })",
        "t('Hello {{name}}', { replace: { ...values } })",
        "t('Hello {{name}}', { replace: { [field]: value } })",
      ])).toEqual([])
    })

    it('takes the keys of a literal replace as the params and reports the keys next to it as unused', async () => {
      expect(await lint([
        "t('Hello {{name}}', { replace: { name } })",
        "t('Hello {{name}}', { replace: { nmae } })",
        "t('Hello {{name}}', { name, replace: { other } })",
        "t('Hello {{name}}', { name, replace: values })",
        // a string replace is not an object, so the options hold the variables
        "t('Hello {{name}}', { name, replace: 'x' })",
      ])).toEqual([
        { text: 'Interpolation parameter "name" was not provided', line: 2 },
        { text: 'Parameter "nmae" is not used in translation string', line: 2 },
        { text: 'Interpolation parameter "name" was not provided', line: 3 },
        { text: 'Parameter "other" is not used in translation string', line: 3 },
        { text: 'Parameter "name" is not used in translation string', line: 3 },
        { text: 'Parameter "name" is not used in translation string', line: 4 },
      ])
    })

    it('still runs "not used" on every written key', async () => {
      expect(await lint([
        "t('Hello {{name}}', { ...values, nmae })",
        // option keys next to a replace are not variables, inside replace they are
        "t('Hello {{name}}', { count, replace: { name, count } })",
      ])).toEqual([
        { text: 'Parameter "nmae" is not used in translation string', line: 1 },
        { text: 'Parameter "count" is not used in translation string', line: 2 },
      ])
    })

    it('handles the 3-argument form the same way', async () => {
      expect(await lint([
        "t('greeting', 'Hello {{name}}', { ...values })",
        "t('greeting', 'Hello {{name}}', { replace: { name } })",
        "t('greeting', 'Hello {{name}}', { replace: { nmae } })",
      ])).toEqual([
        { text: 'Interpolation parameter "name" was not provided', line: 3 },
        { text: 'Parameter "nmae" is not used in translation string', line: 3 },
      ])
    })
  })

  it('should still flag interpolation errors when t() second argument is an object literal (issue #203 regression)', async () => {
    // Ensures the fix for above does not suppress real errors for object literal params
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }

    const sampleCode = `
      t('Use {{FunctionA}} or {{FunctionB}} to handle this case', { wrong: 'value' })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    const texts = result.files['/src/App.tsx'].map(i => i.text)
    expect(texts).toContain('Interpolation parameter "FunctionA" was not provided')
    expect(texts).toContain('Interpolation parameter "FunctionB" was not provided')
    expect(texts).toContain('Parameter "wrong" is not used in translation string')
  })

  it('should still flag genuinely missing params when {{param, format}} syntax is used', async () => {
    // Ensures the fix for #202 doesn't suppress real errors
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        input: ['src/**/*.tsx'],
        functions: ['t'],
      },
      lint: {},
    }

    const sampleCode = `
      t('Hello {{name, uppercase}}!', { wrong: 'world' })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    const texts = result.files['/src/App.tsx'].map(i => i.text)
    // "name" is required by the string but not provided
    expect(texts).toContain('Interpolation parameter "name" was not provided')
    // "wrong" is not reported as unused: next to a formatted interpolation it may be a formatter option (#375)
    expect(texts).not.toContain('Parameter "wrong" is not used in translation string')
  })

  // ── 3-argument t() form ────────────────────────────────────────────────────

  it('should not produce false positives for 3-arg t() calls with correct params', async () => {
    // Reproduces: t('key', 'Default string {{color}}', { color }) should not error
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract, functions: ['t'] },
      lint: {},
    }
    const sampleCode = `
      t('selectColorColor', 'Select color {{color}}', { color })
      t('greetUser', 'Hello {{name}}, you have {{count}} messages', { name, count })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should detect missing params in 3-arg t() calls', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract, functions: ['t'] },
      lint: {},
    }
    const sampleCode = `
      t('selectColorColor', 'Select color {{color}}', { wrong: 'red' })
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    const texts = result.files['/src/App.tsx'].map(i => i.text)
    expect(texts).toContain('Interpolation parameter "color" was not provided')
    expect(texts).toContain('Parameter "wrong" is not used in translation string')
  })

  it('should skip interpolation check when 3rd arg to t() is a variable (not an object literal)', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract, functions: ['t'] },
      lint: {},
    }
    const sampleCode = `
      const opts = { color }
      t('selectColorColor', 'Select color {{color}}', opts)
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
  })

  // ── i18next-instrument-ignore directive ────────────────────────────────────

  it('should suppress hardcoded-string issues on lines following an ignore directive', async () => {
    const config: I18nextToolkitConfig = { ...mockConfig, lint: {} }
    const sampleCode = [
      '<>',
      '{/* i18next-instrument-ignore-next-line */}',
      '<p>This hardcoded string should be ignored</p>',
      '<p>This hardcoded string should still be flagged</p>',
      '</>',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('This hardcoded string should still be flagged')
  })

  it('should suppress interpolation issues on lines following an ignore directive', async () => {
    const config: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract, functions: ['t'] },
      lint: {},
    }
    const sampleCode = [
      '// i18next-instrument-ignore',
      "const msg = t('Hello {{name}}!', { wrong: 'world' })",
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
    expect(Object.keys(result.files)).toHaveLength(0)
  })

  it('should only suppress the line immediately after the ignore directive', async () => {
    const config: I18nextToolkitConfig = { ...mockConfig, lint: {} }
    const sampleCode = [
      '<>',
      '{/* i18next-instrument-ignore-next-line */}',
      '<p>Ignored line</p>',
      '<p>This line is NOT ignored and should be flagged</p>',
      '</>',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('This line is NOT ignored and should be flagged')
  })

  // ── block-scoped ignore directive (issue #265) ─────────────────────────────

  it('should suppress a whole multi-line JSX element following a bare ignore directive', async () => {
    const config: I18nextToolkitConfig = { ...mockConfig, lint: {} }
    const sampleCode = [
      '<>',
      '{/* i18next-instrument-ignore */}',
      '<div',
      '  id="hero"',
      '  className="center">',
      "  Hi, I'm Bob* 👋",
      '</div>',
      '</>',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
  })

  it('should suppress nested children of a JSX element following a bare ignore directive', async () => {
    const config: I18nextToolkitConfig = { ...mockConfig, lint: {} }
    const sampleCode = [
      '<>',
      '{/* i18next-instrument-ignore */}',
      '<div>',
      '  This will be ignored',
      '  <p>and this nested one too</p>',
      '</div>',
      '<p>but this sibling is still flagged</p>',
      '</>',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('but this sibling is still flagged')
  })

  it('should flag the same element when no ignore directive is present (control)', async () => {
    const config: I18nextToolkitConfig = { ...mockConfig, lint: {} }
    const sampleCode = [
      '<>',
      '<div',
      '  id="hero">',
      "  Hi, I'm Bob* 👋",
      '</div>',
      '</>',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx'][0].text).toBe("Hi, I'm Bob* 👋")
  })

  it('should NOT block-scope the -next-line variant on a multi-line element', async () => {
    const config: I18nextToolkitConfig = { ...mockConfig, lint: {} }
    // -next-line only suppresses the single line after the directive (the bare
    // `<div` opening). The text on a later line of the same element stays flagged,
    // proving -next-line is line-precise while the bare form is block-scoped.
    const sampleCode = [
      '<>',
      '{/* i18next-instrument-ignore-next-line */}',
      '<div',
      '  id="hero">',
      '  This child is on a later line and stays flagged',
      '</div>',
      '</>',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(config)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('This child is on a later line and stays flagged')
  })

  // --- Hardcoded string in JSX expression container (issue #244) ---

  it('should detect a hardcoded string inside a JSX expression container', async () => {
    const sampleCode = [
      'function MyComponent() {',
      '  return <div>',
      '        {',
      '          "Is this skipped"',
      '        }',
      '      </div>;',
      '}',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('Is this skipped')
  })

  it('should detect a hardcoded string in a braced JSX attribute', async () => {
    const sampleCode = '<img alt={"A hardcoded alt text"} />'
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(false)
    expect(result.files['/src/App.tsx']).toHaveLength(1)
    expect(result.files['/src/App.tsx'][0].text).toBe('A hardcoded alt text')
  })

  it('should respect ignoredTags for strings inside JSX expression containers', async () => {
    const sampleCode = '<Trans>{"Key inside Trans"}</Trans>'
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
  })

  // --- Line reporting for short strings (issue #283) ---

  it('reports the real line of a short hardcoded string that also occurs earlier as a substring', async () => {
    const sampleCode = [
      "import './settings.scss';",
      '',
      'export const App = () => (',
      '  <span>in</span>',
      ');',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.files['/src/App.tsx']).toEqual([
      expect.objectContaining({ text: 'in', line: 4, type: 'hardcoded' }),
    ])
  })

  it('honours i18next-instrument-ignore-next-line for such a string', async () => {
    const sampleCode = [
      "import './settings.scss';",
      '',
      'export const App = () => (',
      '  // i18next-instrument-ignore-next-line',
      '  <span>in</span>',
      ');',
    ].join('\n')
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const result = await runLinter(mockConfig)

    expect(result.success).toBe(true)
    expect(result.message).toContain('No issues found.')
  })

  // --- Hardcoded text in template literals (issue #392) ---

  describe('template literals (issue #392)', () => {
    const lint = async (jsx: string, extract: Partial<I18nextToolkitConfig['extract']> = {}, lintConfig?: I18nextToolkitConfig['lint']) => {
      vol.fromJSON({ '/src/App.tsx': `const a = (\n${jsx}\n)` })
      const result = await runLinter({ ...mockConfig, extract: { ...mockConfig.extract, ...extract }, lint: lintConfig })
      return (result.files['/src/App.tsx'] ?? []).map(i => `${i.line} ${i.text}`)
    }

    it.each([
      ['<p>{`Backtick child`}</p>', ['2 Backtick child']],
      ['<p>{`(${n}%)`}</p>', ['2 %)']],
      ['<img alt={`Chart`} />', ['2 Chart']],
      ['<img alt={`Chart of ${n} items`} />', ['2 Chart of', '2 items']],
      ['<p>{`\n  Hello ${name},\n  welcome back`}</p>', ['3 Hello', '3 ,\n  welcome back']],
      ['<p>{`It\\u2019s ${n}`}</p>', ['2 It\u2019s']],
    ])('reports the text of %s', async (jsx, issues) => {
      expect(await lint(jsx)).toEqual(issues)
    })

    it('reports the same as for the JSX text it stands for', async () => {
      for (const text of ['Chart of # items', '# / #', '#%', '- #', '#px wide', '#, #', '12 #', 'https://example.com/# x']) {
        const template = await lint(`<p>{\`${text.replaceAll('#', '${n}')}\`}</p>`)
        const jsx = await lint(`<p>${text.replaceAll('#', '{n}')}</p>`)
        expect(template, text).toEqual(jsx)
      }
    })

    it.each([
      '<p>{`${n}`}</p>',
      '<p>{`${first} ${last}`}</p>',
      '<p>{`https://example.com/${id}?tab=edit page`}</p>',
      '<p>{`/files/${id}?as=raw data`}</p>',
      '<p>{`{{count}}`}</p>',
      '<p className={`big ${size} button`} key={`row ${n}`}>{x}</p>',
      '<Trans>{`Hello ${name}`}</Trans>',
      '<code>{`npm install ${name}`}</code>',
      '<p>{css`color: ${red} thing`}</p>',
      '<p>{format(`Hello ${name}`)}</p>',
    ])('reports nothing for %s', async (jsx) => {
      expect(await lint(jsx, { ignoredTags: ['code'] })).toEqual([])
    })

    it.each(['\n', '\r\n'])('reports the line of the text with %j', async (eol) => {
      const code = ['<><p>{`', '', 'Hello ${name},', '  how are you`}</p>', '<p>{`', 'Static`}</p>', '<p>{`\\', 'Continued ${n}`}</p></>'].join(eol)
      const issues = await lint(code)
      expect(issues.map(i => i.replace(/\r?\n/g, '|'))).toEqual(['4 Hello', '4 ,|  how are you', '7 Static', '9 Continued'])
    })

    it('leaves JSX children alone when only attributes are checked', async () => {
      expect(await lint('<img alt={`Chart of ${n}`} title={`Title ${n}`}>{`Child ${n}`}</img>', {}, { acceptedAttributes: ['alt'], acceptedTags: [] })).toEqual(['2 Chart of'])
    })
  })

  // --- String concatenation in translations (issue #275) ---

  describe('lint.ignoredFunctions (issue #382)', () => {
    const lint = async (ignoredFunctions: string[] | undefined, lines: string[]) => {
      vol.fromJSON({ '/src/App.tsx': lines.join('\n') })
      const result = await runLinter({
        ...mockConfig,
        extract: { ...mockConfig.extract, functions: ['t', '*.t', 'mk', 'errors.*'], keySeparator: false, nsSeparator: false },
        lint: ignoredFunctions ? { ignoredFunctions } : {},
      })
      return (result.files['/src/App.tsx'] ?? []).map(({ text, line, type }) => ({ text, line, type }))
    }
    const code = [
      'const mk = (key: string) => key',                                                     // line 1
      "throw new InternalError(mk('Invalid reference to data point {{id}}.'), { id })",        // line 2
      "const e = errors.mark('Missing {{field}}.')",                                          // line 3
      "t('Hello {{name}}')",                                                                  // line 4
      "i18n.t('Bye {{name}}')",                                                               // line 5
      "const s = mk('Total') + ' items'",                                                     // line 6
    ]

    it('does not check the calls of the functions it lists, by name or pattern, and still checks t', async () => {
      const issues = await lint(['mk', 'errors.*'], code)
      expect(issues.map(i => i.line)).toEqual([4, 5])
      expect(issues.every(i => i.type === 'interpolation')).toBe(true)
    })

    it('checks every translation function without it', async () => {
      const issues = await lint(undefined, code)
      expect(issues.map(i => `${i.line}:${i.type}`).sort()).toEqual(['2:interpolation', '3:interpolation', '4:interpolation', '5:interpolation', '6:concatenation'])
    })
  })

  describe('string concatenation (issue #275)', () => {
    const concatConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: { ...mockConfig.extract, functions: ['t', '*.t'] },
      lint: {},
    }
    // Returns only the concatenation-typed issues for a source snippet.
    const concatIssues = async (code: string) => {
      vol.fromJSON({ '/src/App.tsx': code })
      const result = await runLinter(concatConfig)
      return (result.files['/src/App.tsx'] ?? []).filter(i => i.type === 'concatenation')
    }

    it('flags two t() calls concatenated with +', async () => {
      const issues = await concatIssues("const s = t('a') + t('b')")
      expect(issues).toHaveLength(1)
      expect(issues[0].type).toBe('concatenation')
      expect(issues[0].severity).toBe('warning')
      expect(issues[0].text).toContain('Avoid string concatenation')
    })

    it('flags a t() call concatenated with a literal and a variable', async () => {
      const issues = await concatIssues("const s = t('greeting') + ', ' + name")
      expect(issues).toHaveLength(1)
    })

    it('flags a t() call at the end of a concatenation chain', async () => {
      const issues = await concatIssues("const s = count + ' ' + t('items')")
      expect(issues).toHaveLength(1)
    })

    it('reports a chain of three concatenated t() calls only once', async () => {
      const issues = await concatIssues("const s = t('a') + t('b') + t('c')")
      expect(issues).toHaveLength(1)
    })

    it('reports the correct line number', async () => {
      const code = [
        'const a = 1',
        'const b = 2',
        "const s = t('a') + t('b')",
      ].join('\n')
      const issues = await concatIssues(code)
      expect(issues).toHaveLength(1)
      expect(issues[0].line).toBe(3)
    })

    it('does NOT flag t() used only as a nested call argument (numeric +)', async () => {
      const issues = await concatIssues("const i = arr.indexOf(t('x')) + 1")
      expect(issues).toHaveLength(0)
    })

    it('does NOT flag concatenation inside t() arguments (dynamic key)', async () => {
      const issues = await concatIssues("const s = t('prefix.' + suffix)")
      expect(issues).toHaveLength(0)
    })

    it.each([
      "const s = `${t('account')} ${id}`",
      "const s = ` · ${t('account')} ${id}`",
      "const s = `${t('a')}${t('b')}`",
      "const s = `${t('email')}:`",
      "const s = `${(t('a') as string)} b`",
      "const s = `${t('a') + b} c`",
      "const s = `a ${`${t('b')} c`}`",
      "const s = `${t('a')} b` + c",
      "const s = <p>{`${t('account')} ${id}`}</p>",
      "const s = `${(t('a') + b)} c`",
      "const s = `${t('a') + b} and ${t('c') + d}`",
      "const s = (t('a') + b) + c",
      "const s = sql`select ${t('a') + b} as c`",
      "const s = html`<b>${`${t('a')}: `}</b> ${value}`",
    ])('flags it once (issue #392): %s', async (code) => {
      expect(await concatIssues(code)).toHaveLength(1)
    })

    it.each([
      "const s = `${t('a')}`",
      "const s = ` ${t('a')}\\n`",
      'const s = `${name}, ${id}`',
      "const s = `/${t('slug')}/${id}`",
      "const s = `${base}/${t('slug')}`",
      "const s = `#${t('anchor')}`",
      "const s = `tel:${t('phone')}`",
      "const s = `mailto:${mail}?subject=${t('subject')}`",
      "const s = `<b>${t('title')}</b>`",
      "const s = `<${t('title')}>`",
      "const s = `${arr.indexOf(t('x'))} items`",
      'const s = t(`prefix.${suffix}`)',
      "const s = gql`query ${t('a')} b`",
      'type Key = `a.${string}`',
    ])('does NOT flag (issue #392): %s', async (code) => {
      expect(await concatIssues(code)).toHaveLength(0)
    })

    it('still flags a + inside markup in a template literal', async () => {
      expect(await concatIssues("const s = `<p>${t('a') + x}</p>`")).toHaveLength(1)
    })

    it('does NOT flag plain concatenation with no t() call', async () => {
      const issues = await concatIssues("const s = 'a' + 'b'; const n = 1 + 2")
      expect(issues).toHaveLength(0)
    })

    it('does NOT flag a clean t() call with placeholders', async () => {
      const issues = await concatIssues("const s = t('greeting', { name })")
      expect(issues).toHaveLength(0)
    })

    it('flags a sentence split across multiple <Trans> components joined by text', async () => {
      const issues = await concatIssues('const el = <p><Trans>Hello</Trans> and <Trans>World</Trans></p>')
      expect(issues).toHaveLength(1)
      expect(issues[0].text).toContain('<Trans>')
    })

    it('does NOT flag <Trans> components in separate parent elements', async () => {
      const issues = await concatIssues('const el = <div><div><Trans>A</Trans></div><div><Trans>B</Trans></div></div>')
      expect(issues).toHaveLength(0)
    })

    it('does NOT flag a single <Trans> next to literal text', async () => {
      const issues = await concatIssues('const el = <p>Welcome <Trans>back</Trans></p>')
      expect(issues).toHaveLength(0)
    })

    // Issue #275 follow-up cases 3 & 4: ≥2 adjacent translation units (Trans or {t()}).

    it('flags two adjacent <Trans> separated only by whitespace', async () => {
      const issues = await concatIssues('const el = <p><Trans>A</Trans> <Trans>B</Trans></p>')
      expect(issues).toHaveLength(1)
    })

    it('flags a <Trans> adjacent to a {t()} expression', async () => {
      const issues = await concatIssues('const el = <div><Trans>new</Trans>{t("cat")}</div>')
      expect(issues).toHaveLength(1)
    })

    it('flags two adjacent {t()} expressions', async () => {
      const issues = await concatIssues('const el = <div>{t("a")}{t("b")}</div>')
      expect(issues).toHaveLength(1)
    })

    it('does NOT flag a single {t()} expression on its own', async () => {
      const issues = await concatIssues('const el = <div>{t("only")}</div>')
      expect(issues).toHaveLength(0)
    })

    it('does NOT flag a single <Trans> next to punctuation (cases 1 & 2 deferred)', async () => {
      const dash = await concatIssues('const el = <div>- <Trans>abc</Trans></div>')
      const colon = await concatIssues('const el = <div><Trans>abc</Trans>:</div>')
      expect(dash).toHaveLength(0)
      expect(colon).toHaveLength(0)
    })

    it('does NOT flag a translation next to a non-translation expression', async () => {
      const issues = await concatIssues('const el = <div>{t("greeting")} {userName}</div>')
      expect(issues).toHaveLength(0)
    })

    // Issue #275 cases 1 & 2: punctuation glued onto a translation (opt-in).

    describe('checkPunctuationConcatenation (opt-in)', () => {
      const punctIssues = async (code: string, setting: any = 'warn') => {
        vol.fromJSON({ '/src/App.tsx': code })
        const result = await runLinter({
          ...mockConfig,
          extract: { ...mockConfig.extract, functions: ['t', '*.t'] },
          lint: { checkPunctuationConcatenation: setting },
        })
        return (result.files['/src/App.tsx'] ?? []).filter(i => i.type === 'concatenation')
      }

      it('is off by default', async () => {
        const issues = await concatIssues('const el = <div><Trans>abc</Trans>:</div>')
        expect(issues).toHaveLength(0)
      })

      it('flags a trailing colon after <Trans>', async () => {
        const issues = await punctIssues('const el = <div><Trans>abc</Trans>:</div>')
        expect(issues).toHaveLength(1)
        expect(issues[0].severity).toBe('warning')
        expect(issues[0].text).toContain('punctuation')
      })

      it('flags a leading dash before <Trans>', async () => {
        const issues = await punctIssues('const el = <div>- <Trans>abc</Trans></div>')
        expect(issues).toHaveLength(1)
      })

      it('flags punctuation next to a {t()} expression', async () => {
        const issues = await punctIssues('const el = <div>{t("label")}:</div>')
        expect(issues).toHaveLength(1)
      })

      it('reports the line the punctuation is on, not the parent tag', async () => {
        const code = ['const el = (', '  <div>', '    - <Trans>abc</Trans>', '  </div>', ')'].join('\n')
        const issues = await punctIssues(code)
        expect(issues).toHaveLength(1)
        expect(issues[0].line).toBe(3)
      })

      it("supports 'error' severity", async () => {
        const issues = await punctIssues('const el = <div><Trans>abc</Trans>:</div>', 'error')
        expect(issues[0].severity).toBe('error')
      })

      it('does NOT flag punctuation with no adjacent translation', async () => {
        const issues = await punctIssues('const el = <div><span>x</span>:</div>')
        expect(issues).toHaveLength(0)
      })

      it('does not double-report when the element already has 2+ translations', async () => {
        // The sibling-units rule already covers this; only one issue should surface.
        const issues = await punctIssues('const el = <div><Trans>a</Trans>: <Trans>b</Trans></div>')
        expect(issues).toHaveLength(1)
      })

      it('can be suppressed with an ignore directive', async () => {
        const code = [
          'const el = (',
          '  <div>',
          '    {/* i18next-instrument-ignore-next-line */}',
          '    <Trans>abc</Trans>:',
          '  </div>',
          ')',
        ].join('\n')
        const issues = await punctIssues(code)
        expect(issues).toHaveLength(0)
      })
    })

    it('can be disabled via lint.checkConcatenation: false', async () => {
      vol.fromJSON({ '/src/App.tsx': "const s = t('a') + t('b')" })
      const result = await runLinter({
        ...mockConfig,
        extract: { ...mockConfig.extract, functions: ['t', '*.t'] },
        lint: { checkConcatenation: false },
      })
      expect(result.success).toBe(true)
      expect(result.message).toContain('No issues found.')
    })

    it('does NOT fail the run (success stays true) for concatenation-only warnings', async () => {
      vol.fromJSON({ '/src/App.tsx': "const s = t('a') + t('b')" })
      const result = await runLinter(concatConfig)
      // Warning is reported (file present) but the run succeeds — CI must not fail.
      expect(result.success).toBe(true)
      expect(result.files['/src/App.tsx'].some(i => i.type === 'concatenation')).toBe(true)
      expect(result.message).toContain('Linter found')
    })

    it('DOES fail the run when an error-severity issue is also present', async () => {
      // Hardcoded string (error) + concatenation (warning) → run fails on the error.
      vol.fromJSON({ '/src/App.tsx': "const el = <p>Hardcoded here</p>; const s = t('a') + t('b')" })
      const result = await runLinter(concatConfig)
      expect(result.success).toBe(false)
    })

    it("checkConcatenation: 'error' promotes issues to error severity and fails the run", async () => {
      vol.fromJSON({ '/src/App.tsx': "const s = t('a') + t('b')" })
      const result = await runLinter({
        ...mockConfig,
        extract: { ...mockConfig.extract, functions: ['t', '*.t'] },
        lint: { checkConcatenation: 'error' },
      })
      const issues = (result.files['/src/App.tsx'] ?? []).filter(i => i.type === 'concatenation')
      expect(issues).toHaveLength(1)
      expect(issues[0].severity).toBe('error')
      expect(result.success).toBe(false)
    })

    it("checkConcatenation: 'warn' reports as a non-failing warning", async () => {
      vol.fromJSON({ '/src/App.tsx': "const s = t('a') + t('b')" })
      const result = await runLinter({
        ...mockConfig,
        extract: { ...mockConfig.extract, functions: ['t', '*.t'] },
        lint: { checkConcatenation: 'warn' },
      })
      const issues = (result.files['/src/App.tsx'] ?? []).filter(i => i.type === 'concatenation')
      expect(issues[0].severity).toBe('warning')
      expect(result.success).toBe(true)
    })

    it("checkConcatenation: 'off' disables the check", async () => {
      vol.fromJSON({ '/src/App.tsx': "const s = t('a') + t('b')" })
      const result = await runLinter({
        ...mockConfig,
        extract: { ...mockConfig.extract, functions: ['t', '*.t'] },
        lint: { checkConcatenation: 'off' },
      })
      expect(result.success).toBe(true)
      expect(result.message).toContain('No issues found.')
    })

    it("checkConcatenation: 'error' makes the CLI print Error and exit the process", async () => {
      const logs: string[] = []
      const logger = { info: (m: string) => { logs.push(m) }, warn: (m: string) => { logs.push(m) }, error: (m: string) => { logs.push(m) } }
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((() => undefined) as any))
      vol.fromJSON({ '/src/App.tsx': "const s = t('a') + t('b')" })

      await runLinterCli({
        ...mockConfig,
        extract: { ...mockConfig.extract, functions: ['t', '*.t'] },
        lint: { checkConcatenation: 'error' },
      }, { logger: logger as any })

      const output = logs.join('\n')
      expect(output).toContain('Error:')
      expect(output).toContain('String concatenation')
      expect(exitSpy).toHaveBeenCalledWith(1)
      exitSpy.mockRestore()
    })

    it('reports concatenation as a Warning (not Error) and does not exit the process', async () => {
      const logs: string[] = []
      const logger = { info: (m: string) => { logs.push(m) }, warn: (m: string) => { logs.push(m) }, error: (m: string) => { logs.push(m) } }
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((() => undefined) as any))
      vol.fromJSON({ '/src/App.tsx': "const s = t('a') + t('b')" })

      await runLinterCli(concatConfig, { logger: logger as any })

      const output = logs.join('\n')
      expect(output).toContain('Warning:')
      expect(output).toContain('String concatenation')
      expect(output).not.toContain('Error:')
      expect(exitSpy).not.toHaveBeenCalled()
      exitSpy.mockRestore()
    })

    it('prints the summary after the report, so a long report does not hide it', async () => {
      const logs: string[] = []
      const logger = { info: (m: string) => { logs.push(m) }, warn: (m: string) => { logs.push(m) }, error: (m: string) => { logs.push(m) } }
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((() => undefined) as any))
      vol.fromJSON({ '/src/App.tsx': "const s = t('a') + t('b')" })

      await runLinterCli(concatConfig, { logger: logger as any })

      const summary = logs.findIndex(l => l.includes('Linter found 1 potential issues.'))
      const detail = logs.findIndex(l => l.includes('String concatenation'))
      expect(detail).toBeGreaterThan(-1)
      expect(summary).toBeGreaterThan(detail)
      exitSpy.mockRestore()
    })
  })
})
