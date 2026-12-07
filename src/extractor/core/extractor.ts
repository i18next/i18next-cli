import { createSpinnerLike } from '../../utils/wrap-ora.js'
import { styleText } from 'node:util'
import { parse } from '@swc/core'
import type { Module } from '@swc/types'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, extname } from 'node:path'
import type { Logger, I18nextToolkitConfig, Plugin, PluginContext, TranslationResult } from '../../types.js'
import { findKeys } from './key-finder.js'
import { getTranslations } from './translation-manager.js'
import { validateExtractorConfig, ExtractorError } from '../../utils/validation.js'
import { ConflictError } from '../plugin-manager.js'
import { extractKeysFromComments } from '../parsers/comment-parser.js'
import { normalizeSpansToCharIndices, blankTextTokens } from '../parsers/ast-utils.js'
import { ASTVisitors } from './ast-visitors.js'
import { ConsoleLogger } from '../../utils/logger.js'
import { serializeTranslationFile, loadRawJson5Content, inferFormatFromPath } from '../../utils/file-utils.js'
import { printUntranslatedFunnel } from '../../utils/locize-funnel.js'
import { getNestedKeys, getNestedValue } from '../../utils/nested-object.js'

const LOCIZE_SIGNUP_URL = 'https://www.locize.app/register?from=i18next_cli__extract'

/**
 * Main extractor function that runs the complete key extraction and file generation process.
 *
 * This is the primary entry point that:
 * 1. Validates configuration
 * 2. Sets up default sync options
 * 3. Finds all translation keys across source files
 * 4. Generates/updates translation files for all locales
 * 5. Provides progress feedback via spinner
 * 6. Returns whether any files were updated
 *
 * @param config - The i18next toolkit configuration object
 * @param logger - Logger instance for output (defaults to ConsoleLogger)
 * @returns Promise resolving to boolean indicating if any files were updated
 *
 * @throws {ExtractorError} When configuration validation fails or extraction process encounters errors
 *
 * @example
 * ```typescript
 * const config = await loadConfig()
 * const updated = await runExtractor(config)
 * if (updated) {
 *   console.log('Translation files were updated')
 * }
 * ```
 */
export async function runExtractor (
  config: I18nextToolkitConfig,
  options: {
    isWatchMode?: boolean,
    isDryRun?: boolean,
    syncPrimaryWithDefaults?: boolean,
    syncAll?: boolean,
    trustDerivedDefaults?: boolean,
    quiet?: boolean,
    logger?: Logger
  } = {}
): Promise<{ anyFileUpdated: boolean; hasErrors: boolean; results: TranslationResult[] }> {
  config.extract.primaryLanguage ||= config.locales[0] || 'en'
  config.extract.secondaryLanguages ||= config.locales.filter((l: string) => l !== config?.extract?.primaryLanguage)

  // Ensure default function and component names are set if not provided.
  config.extract.functions ||= ['t', '*.t']
  config.extract.transComponents ||= ['Trans']

  validateExtractorConfig(config)

  const plugins = config.plugins || []
  const internalLogger = options.logger ?? new ConsoleLogger()
  // Only pass logger to spinner if explicitly provided
  const spinner = createSpinnerLike('Running i18next key extractor...\n', { quiet: !!options.quiet, logger: options.logger })

  try {
    const fileErrors: string[] = []
    const { allKeys, objectKeys, keepPatterns } = await findKeys(config, internalLogger, fileErrors)
    spinner.text = `Found ${allKeys.size} unique keys. Updating translation files...`

    const results = await getTranslations(allKeys, objectKeys, config, {
      keepPatterns,
      syncPrimaryWithDefaults: options.syncPrimaryWithDefaults,
      syncAll: options.syncAll,
      trustDerivedDefaults: options.trustDerivedDefaults,
      logger: options.logger
    })

    let anyFileUpdated = false
    for (const result of results) {
      if (result.updated) {
        anyFileUpdated = true
        if (!options.isDryRun) {
          // prefer explicit outputFormat; otherwise infer from file extension per-file
          const effectiveFormat = config.extract.outputFormat ?? inferFormatFromPath(result.path)
          const rawContent = effectiveFormat === 'json5'
            ? (await loadRawJson5Content(result.path)) ?? undefined
            : undefined
          const fileContent = serializeTranslationFile(
            result.newTranslations,
            effectiveFormat,
            config.extract.indentation,
            rawContent
          )
          await mkdir(dirname(result.path), { recursive: true })
          await writeFile(result.path, fileContent)
          internalLogger.info(styleText('green', `Updated: ${result.path}`))
        }
      }
    }

    // Run afterSync hooks from plugins
    if (plugins.length > 0) {
      spinner.text = 'Running post-extraction plugins...'
      for (const plugin of plugins) {
        await plugin.afterSync?.(results, config, { isDryRun: !!options.isDryRun })
      }
    }

    const completionMessage = fileErrors.length > 0
      ? styleText('bold', `Extraction complete, but ignored ${fileErrors.length} file${fileErrors.length === 1 ? '' : 's'}!`)
      : styleText('bold', 'Extraction complete!')
    spinner.succeed(completionMessage)

    // Show the funnel message only if files were actually changed.
    if (anyFileUpdated && !options.isDryRun && !options.quiet) {
      const keySeparator = config.extract.keySeparator ?? '.'
      const countEmpty = (obj: Record<string, any>) => getNestedKeys(obj, keySeparator).filter(key => getNestedValue(obj, key, keySeparator) === '').length
      const gaps = (config.extract.secondaryLanguages ?? []).map(locale => ({
        locale,
        untranslated: results.filter(r => r.locale === locale).reduce((sum, r) => sum + countEmpty(r.newTranslations), 0)
      }))
      const log = typeof internalLogger.info === 'function' ? (msg: string) => internalLogger.info(msg) : undefined
      await printUntranslatedFunnel('extract', gaps, LOCIZE_SIGNUP_URL, log)
    }

    return { anyFileUpdated, hasErrors: fileErrors.length > 0, results }
  } catch (error) {
    spinner.fail(styleText('red', 'Extraction failed.'))
    // Re-throw or handle error
    throw error
  }
}

/**
 * Returns true when the given file extension (e.g. '.svelte') is explicitly
 * referenced in at least one of the input glob patterns.
 *
 * This is used to decide whether to emit a warning when a non-native file is
 * skipped because no plugin handled it.  A pattern like `src/**\/*.{ts,svelte}`
 * or `src/**\/*.svelte` clearly signals intent; a catch-all like `src/**\/*`
 * does not.
 *
 * @internal
 */
function isExtExplicitlyInInputPatterns (ext: string, input: string | string[]): boolean {
  const patterns = Array.isArray(input) ? input : [input]
  // Strip the leading dot for matching (e.g. '.svelte' → 'svelte')
  const bare = ext.startsWith('.') ? ext.slice(1) : ext
  return patterns.some(p => {
    // Matches both `*.svelte` and `*.{ts,svelte}` style patterns
    const escaped = bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`[{,*]${escaped}[},*]|[.]${escaped}(?:[^a-z]|$)`).test(p)
  })
}

/** Extensions SWC parses as they are; any other file needs a plugin (`onLoad` for extract, `lintOnLoad` for lint). @internal */
export const nativeExtensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']

/**
 * Called for a non-native file no plugin handled, which extract and lint skip. Warns when the
 * extension is listed in the input patterns: the developer likely forgot to install or register
 * the plugin (e.g. for Svelte or Vue).
 *
 * @internal
 */
export function warnUnhandledFile (file: string, fileExt: string, input: string | string[], logger: Logger): void {
  if (!isExtExplicitlyInInputPatterns(fileExt, input)) return
  logger.warn(
    `No plugin handled "${file}" (${fileExt}). ` +
    `If ${fileExt} files hold translations, ` +
    'make sure the appropriate plugin is installed and added to your config.' +
    (fileExt === '.astro' ? ' For .astro files: npm install -D i18next-cli-plugin-astro' : '')
  )
}

const extractionSiteRegexes = new WeakMap<object, RegExp>()

/**
 * Cheap textual test for anything the extraction walk can turn into a key: a call
 * to a configured function (`t(`, `i18n.t(`, `t?.(`, `t<Ns>(`, `new TranslatedError(`, a
 * `t(` comment), or a mention of what binds a translation function under any name
 * (useTranslation-style hooks, getFixedT, TFunction params) or of a Trans component.
 * A false positive only costs a parse; a false negative would drop keys.
 *
 * @internal
 */
function mayContainExtractionSite (code: string, config: Omit<I18nextToolkitConfig, 'plugins'>): boolean {
  let re = extractionSiteRegexes.get(config)
  if (!re) {
    const calls = new Set(['t'])
    // `<Translation>` and `withTranslation` pass a `t` that may be named anything; they count only
    // when imported from react-i18next or next-i18next, so a file is read for that import and not
    // for every mention of the word `Translation`
    const names = new Set(['getFixedT', 'TFunction', 'react-i18next', 'next-i18next'])
    for (const fn of config.extract.functions || ['t', '*.t']) {
      // 'tProps.*' matches any `tProps.<x>(` call, so the prefix is what to look for
      if (fn.endsWith('.*')) names.add(fn.slice(0, -2).split('.').pop()!)
      else calls.add(fn.split('.').pop()!)
    }
    for (const hook of config.extract.useTranslationNames || ['useTranslation', 'getT', 'useT']) {
      names.add(typeof hook === 'string' ? hook : hook.name)
    }
    for (const component of config.extract.transComponents || ['Trans']) names.add(component.split('.').pop()!)
    // always extracted, see JSXHandler
    names.add('IcuTrans')
    names.add('IcuTransWithoutContext')
    names.add('icu.macro')
    const alt = (set: Set<string>) => [...set].map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
    re = new RegExp(`(?<!\\w)(?:(?:${alt(calls)})\\s*(?:\\?\\.\\s*)?[(<]|(?:${alt(names)})(?![\\w$]))`)
    extractionSiteRegexes.set(config, re)
  }
  return re.test(code)
}

/**
 * Processes an individual source file for translation key extraction.
 *
 * This function:
 * 1. Reads the source file
 * 2. Runs plugin onLoad hooks for code transformation
 * 3. Parses the code into an Abstract Syntax Tree (AST) using SWC
 * 4. Extracts keys from comments using regex patterns
 * 5. Traverses the AST using visitors to find translation calls
 * 6. Runs plugin onVisitNode hooks for custom extraction logic
 *
 * @param file - Path to the source file to process
 * @param config - The i18next toolkit configuration object
 * @param logger - Logger instance for output
 * @param allKeys - Map to accumulate found translation keys
 *
 * @throws {ExtractorError} When file processing fails
 *
 * @internal
 */
export async function processFile (
  file: string,
  plugins: Plugin[],
  astVisitors: ASTVisitors,
  pluginContext: PluginContext,
  config: Omit<I18nextToolkitConfig, 'plugins'>,
  logger: Logger = new ConsoleLogger(),
  fileErrors?: string[]
): Promise<void> {
  try {
    // Skip directories that happen to match file-extension globs (e.g. a directory named "Foo.tsx")
    const fileStat = await stat(file)
    if (fileStat.isDirectory()) return

    let code = await readFile(file, 'utf-8')

    // Run onLoad hooks from plugins with error handling.
    // Track whether any plugin actually transformed the code so we can make
    // the right parse decision for non-native file types (e.g. .svelte, .vue).
    let wasTransformedByPlugin = false
    for (const plugin of plugins) {
      try {
        const result = await plugin.onLoad?.(code, file)
        if (result !== undefined) {
          code = result
          wasTransformedByPlugin = true
          // No break — plugins chain: each receives the previous plugin's output
        }
      } catch (err) {
        logger.warn(`Plugin ${plugin.name} onLoad failed:`, err)
        // Continue with the original code if the plugin fails
      }
    }

    // Determine parser options.
    // For non-native extensions (e.g. .svelte, .vue):
    //   - If a plugin transformed the code, parse the *result* as tsx (most
    //     permissive SWC syntax) regardless of the original extension.
    //   - If no plugin handled the file, skip it gracefully — there is nothing
    //     SWC can do with raw .svelte/.vue markup.
    const fileExt = extname(file).toLowerCase()
    const isNativeExt = nativeExtensions.includes(fileExt)

    if (!isNativeExt && !wasTransformedByPlugin) {
      warnUnhandledFile(file, fileExt, config.extract.input, logger)
      return
    }

    // A file that mentions no translation function, hook or component cannot yield
    // a key, so skip the parse and walk (#297). The pre-scan has already harvested
    // its constants and types for the other files. onVisitNode plugins see every node.
    if (!plugins.some(p => p.onVisitNode) && !mayContainExtractionSite(code, config)) return

    // When a plugin transformed a non-native file, always use tsx so SWC can
    // handle TypeScript syntax that the plugin may have extracted from the file.
    const effectiveExt = (!isNativeExt && wasTransformedByPlugin) ? '.tsx' : fileExt
    const isTypeScriptFile = effectiveExt === '.ts' || effectiveExt === '.tsx' || effectiveExt === '.mts' || effectiveExt === '.cts'
    const isTSX = effectiveExt === '.tsx'
    const isJSX = effectiveExt === '.jsx'

    let ast: Module
    try {
      ast = await parse(code, {
        syntax: isTypeScriptFile ? 'typescript' : 'ecmascript',
        tsx: isTSX,
        jsx: isJSX,
        decorators: true,
        dynamicImport: true,
        comments: true,
      })
    } catch (err) {
      // Fallback for .ts files with JSX (already present); JSX in a .js file is common enough to need no note
      if (effectiveExt === '.ts' && !isTSX) {
        try {
          ast = await parse(code, {
            syntax: 'typescript',
            tsx: true,
            decorators: true,
            dynamicImport: true,
            comments: true,
          })
        } catch (err2) {
          throw new ExtractorError('Failed to process file', file, err2 as Error)
        }
      // Fallback for .js and .mjs files with JSX
      } else if ((effectiveExt === '.js' || effectiveExt === '.mjs') && !isJSX) {
        try {
          ast = await parse(code, {
            syntax: 'ecmascript',
            jsx: true,
            decorators: true,
            dynamicImport: true,
            comments: true,
          })
        } catch (err2) {
          throw new ExtractorError('Failed to process file', file, err2 as Error)
        }
      // Fallback for plugin output that is valid TypeScript but not valid TSX,
      // e.g. a generic arrow function `<T>(x: T) => x` from `<script lang="ts">`
      } else if (isTSX && !isNativeExt && wasTransformedByPlugin) {
        try {
          ast = await parse(code, {
            syntax: 'typescript',
            tsx: false,
            decorators: true,
            dynamicImport: true,
            comments: true,
          })
          logger.info?.(`Parsed ${file} using TypeScript fallback`)
        } catch (err2) {
          throw new ExtractorError('Failed to process file', file, err2 as Error)
        }
      } else {
        throw new ExtractorError('Failed to process file', file, err as Error)
      }
    }

    // Normalize SWC span offsets so every span is a file-relative (0-based)
    // character index.  SWC accumulates byte offsets across successive parse()
    // calls and Module.span.start points to the first token, NOT to byte 0 of
    // the source.
    normalizeSpansToCharIndices(ast, code)

    // "Wire up" the visitor's scope method to the context.
    // This avoids a circular dependency while giving plugins access to the scope.
    pluginContext.getVarFromScope = astVisitors.getVarFromScope.bind(astVisitors)
    pluginContext.setVarInScope = astVisitors.scopeManager.setVarInScope.bind(astVisitors.scopeManager)

    // Pass BOTH file and code
    astVisitors.setCurrentFile(file, code)

    // 3. FIRST: Visit the AST to build scope information
    astVisitors.visit(ast)

    // 4. THEN: Extract keys from comments with scope resolution (now scope info is available).
    // Strings, templates, regex literals and JSX text are blanked first: a `//` or `/*` in them is no comment (#337)
    if (config.extract.extractFromComments !== false) {
      extractKeysFromComments(blankTextTokens(ast, code), pluginContext, config, astVisitors.getVarFromScope.bind(astVisitors), astVisitors.keepPatterns)
    }
  } catch (error) {
    // Re-throw ConflictError so warnOnConflicts: 'error' aborts extraction
    if (error instanceof ConflictError) {
      throw error
    }
    logger.warn(`${styleText('yellow', 'Skipping file due to error:')} ${file}`)

    const err = error as any
    const msg =
      typeof err?.message === 'string' && err.message.trim().length > 0
        ? err.message
        : (typeof err === 'string' ? err : '') || err?.toString?.() || 'Unknown error'

    logger.warn(`  ${msg}`)

    // If message is missing, stack is often the only useful clue
    if ((!err?.message || String(err.message).trim() === '') && err?.stack) {
      logger.warn(`  ${String(err.stack)}`)
    }

    // Record the failure so callers can exit non-zero even though we continue extraction
    fileErrors?.push(file)
  }
}

/**
 * Lightweight pre-scan pass for a single file.
 *
 * Parses the file and calls `astVisitors.preScanForConstants()` to populate
 * cross-file shared constant / type-alias / array tables WITHOUT extracting
 * any translation keys or running plugin hooks.
 *
 * Intended to be called for ALL files in a first pass before `processFile` is
 * called for any file, ensuring that exported identifier references such as
 * `NS_CALENDAR` from `@core/translations/ns` are resolved in all files
 * regardless of processing order.
 *
 * @param file   - Absolute or CWD-relative path of the source file to pre-scan
 * @param astVisitors - Shared visitor instance (holds the shared constant tables)
 * @param config - Extractor configuration (without plugins)
 * @param logger - Logger for warnings/errors
 * @param fileErrors - Optional array to collect per-file error messages
 */
export async function preScanFile (
  file: string,
  astVisitors: ASTVisitors,
  config: Omit<I18nextToolkitConfig, 'plugins'>,
  logger: Logger = new ConsoleLogger(),
  fileErrors?: string[]
): Promise<void> {
  try {
    // Skip directories that happen to match file-extension globs (e.g. a directory named "Foo.tsx")
    const fileStat = await stat(file)
    if (fileStat.isDirectory()) return

    const code = await readFile(file, 'utf-8')
    const fileExt = extname(file).toLowerCase()

    // Non-native files (e.g. .svelte, .vue) cannot be parsed by SWC in the
    // pre-scan pass — plugins have not run yet so no onLoad transformation is
    // available.  Skip them silently; processFile will handle them correctly.
    if (!nativeExtensions.includes(fileExt)) return

    const isTypeScriptFile = fileExt === '.ts' || fileExt === '.tsx' || fileExt === '.mts' || fileExt === '.cts'
    const isTSX = fileExt === '.tsx'
    const isJSX = fileExt === '.jsx'

    let ast: Module
    try {
      ast = await parse(code, {
        syntax: isTypeScriptFile ? 'typescript' : 'ecmascript',
        tsx: isTSX,
        jsx: isJSX,
        decorators: true,
        dynamicImport: true,
        comments: true,
      })
    } catch (err) {
      if (fileExt === '.ts' && !isTSX) {
        try {
          ast = await parse(code, { syntax: 'typescript', tsx: true, decorators: true, dynamicImport: true, comments: true })
        } catch (err2) {
          throw new ExtractorError('Failed to pre-scan file', file, err2 as Error)
        }
      } else if ((fileExt === '.js' || fileExt === '.mjs') && !isJSX) {
        try {
          ast = await parse(code, { syntax: 'ecmascript', jsx: true, decorators: true, dynamicImport: true, comments: true })
        } catch (err2) {
          throw new ExtractorError('Failed to pre-scan file', file, err2 as Error)
        }
      } else {
        throw new ExtractorError('Failed to pre-scan file', file, err as Error)
      }
    }

    normalizeSpansToCharIndices(ast, code)

    astVisitors.setCurrentFile(file, code)
    astVisitors.preScanForConstants(ast)
  } catch (error) {
    if (error instanceof ConflictError) throw error
    logger.warn(`${styleText('yellow', 'Skipping file in constants pre-scan due to error:')} ${file}`)
    const err = error as any
    const msg = typeof err?.message === 'string' && err.message.trim().length > 0
      ? err.message
      : (typeof err === 'string' ? err : '') || err?.toString?.() || 'Unknown error'
    if (fileErrors) fileErrors.push(`${file}: ${msg}`)
  }
}

/**
 * Used primarily for testing and programmatic access.
 *
 * @param config - The i18next toolkit configuration object
 * @returns Promise resolving to array of translation results
 *
 * @example
 * ```typescript
 * const results = await extract(config)
 * for (const result of results) {
 *   console.log(`${result.path}: ${result.updated ? 'Updated' : 'No changes'}`)
 * }
 * ```
 */
export async function extract (config: I18nextToolkitConfig, { syncPrimaryWithDefaults = false }: { syncPrimaryWithDefaults?: boolean } = {}): Promise<TranslationResult[]> {
  config.extract.primaryLanguage ||= config.locales[0] || 'en'
  config.extract.secondaryLanguages ||= config.locales.filter((l: string) => l !== config?.extract?.primaryLanguage)
  config.extract.functions ||= ['t', '*.t']
  config.extract.transComponents ||= ['Trans']
  const { allKeys, objectKeys, keepPatterns } = await findKeys(config)
  return getTranslations(allKeys, objectKeys, config, { syncPrimaryWithDefaults, keepPatterns })
}
