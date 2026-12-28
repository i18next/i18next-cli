import { glob } from 'glob'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { I18nextToolkitConfig, Logger, RenameKeyResult } from './types.js'
import { ConsoleLogger } from './utils/logger.js'
import { loadTranslationFile, serializeTranslationFile, getOutputPath, getNamespaceFromOutputPath, inferFormatFromPath } from './utils/file-utils.js'
import { getNestedKeys, getNestedValue, setNestedValue, naturalLanguageRegexFor, storedKeySeparator } from './utils/nested-object.js'
import { shouldShowFunnel, recordFunnelShown } from './utils/funnel-msg-tracker.js'
import { escapeRegex, scanSource, type KeyParts as BaseKeyParts, type RenamedSource, type SourceRename } from './rename-key-source.js'
import { styleText } from 'node:util'

const pluralSuffixes = ['zero', 'one', 'two', 'few', 'many', 'other']

const pluralSuffixRegex = (config: I18nextToolkitConfig): string => {
  const separator = escapeRegex(config.extract.pluralSeparator ?? '_')
  return `${separator}(?:ordinal${separator})?(?:${pluralSuffixes.join('|')})`
}

// A stored form of `key`: a plural form (`key_one`, `key_ordinal_one`) or, for the context values the code uses with
// it, a context form (`key_male`, `key_male_one`). The captured suffix starts with its separator.
const formRegex = (key: string, config: I18nextToolkitConfig, contexts: string[] = []): RegExp => {
  const context = contexts.length > 0
    ? `(?:${escapeRegex(config.extract.contextSeparator ?? '_')}(?:${contexts.map(escapeRegex).join('|')}))?`
    : ''
  return new RegExp(`^${escapeRegex(key)}(?=.)(${context}(?:${pluralSuffixRegex(config)})?)$`)
}

// The input globs with Windows backslashes as forward slashes: glob reads a backslash as an escape.
const sourcePatterns = (config: I18nextToolkitConfig): string[] =>
  (Array.isArray(config.extract.input) ? config.extract.input : [config.extract.input]).map(pattern => pattern.replace(/\\/g, '/'))

/**
 * The stored plural and context forms of `key`, top-level (`key_one`) or nested next to it
 * (`{ cart: { item_one } }` for `cart.item`), as flattened keys.
 */
function findForms (translations: any, key: string, config: I18nextToolkitConfig, contexts?: string[]): Array<{ flatKey: string; suffix: string }> {
  if (!translations || typeof translations !== 'object') return []
  const re = formRegex(key, config, contexts)
  const forms: Array<{ flatKey: string; suffix: string }> = []
  for (const k of getNestedKeys(translations, config.extract.keySeparator ?? '.')) {
    const m = k.match(re)
    if (m) forms.push({ flatKey: k, suffix: m[1] })
  }
  return forms
}

/**
 * Renames a translation key across all source files and translation files.
 *
 * This function performs a comprehensive key rename operation:
 * 1. Validates the old and new key names
 * 2. Checks for conflicts in translation files
 * 3. Updates all occurrences in source code (AST-based), and names the ones it can't rename
 * 4. Updates all translation files for all locales
 * 5. Preserves the original translation values
 *
 * @param config - The i18next toolkit configuration
 * @param oldKey - The current key to rename (may include namespace prefix)
 * @param newKey - The new key name (may include namespace prefix)
 * @param options - Rename options (dry-run mode, etc.)
 * @param logger - Logger instance for output
 * @returns Result object with update status and file lists
 *
 * @example
 * ```typescript
 * // Basic rename
 * const result = await runRenameKey(config, 'old.key', 'new.key')
 *
 * // With namespace
 * const result = await runRenameKey(config, 'common:button.submit', 'common:button.save')
 *
 * // Dry run to preview changes
 * const result = await runRenameKey(config, 'old.key', 'new.key', { dryRun: true })
 * ```
 */
export async function runRenameKey (
  config: I18nextToolkitConfig,
  oldKey: string,
  newKey: string,
  options: {
    dryRun?: boolean
  } = {},
  logger: Logger = new ConsoleLogger()
): Promise<RenameKeyResult> {
  const { dryRun = false } = options

  // Validate keys
  const validation = validateKeys(oldKey, newKey, config)
  if (!validation.valid) {
    return {
      success: false,
      sourceFiles: [],
      translationFiles: [],
      error: validation.error
    }
  }

  // Parse namespace from keys
  const oldParts = parseKeyWithNamespace(oldKey, config)
  const newParts = parseKeyWithNamespace(newKey, config)
  // The context values the code uses with the old key. A context form (`friend_male`) can't be told from another key
  // (`friend_list`) by its name, so only the values the extractor generates variants for count.
  const source = await scanSource({ ...config, extract: { ...config.extract, input: sourcePatterns(config) } }, oldParts, new RegExp(`${pluralSuffixRegex(config)}$`))
  oldParts.contexts = newParts.contexts = source.contexts

  // Check for conflicts in translation files
  const conflicts = await checkConflicts(newParts, config)
  if (conflicts.length > 0) {
    // If the old key doesn't exist in any translation file, treat this as a
    // no-op (allow the command to succeed). This mirrors previous behavior
    // where renaming a missing key doesn't fail just because the target
    // already exists (it avoids blocking repeated/no-op renames).
    const oldExists = await checkOldKeyExists(oldParts, config)
    if (oldExists) {
      return {
        success: false,
        sourceFiles: [],
        translationFiles: [],
        conflicts,
        error: 'Target key already exists in translation files'
      }
    }
    // otherwise: old key not present -> continue (no-op)
  }

  // Build a quick map of which namespaces contain which keys (union across locales).
  // This allows us to decide, per-call, whether an explicit `{ ns: 'x' }` refers to
  // the namespace we're renaming, and whether that namespace actually contains the key.
  const namespaceKeyMap = await buildNamespaceKeyMap(config)

  logger.info(`🔍 Scanning for usages of "${oldKey}"...`)

  // Find and update source files
  const oldForms = formRegex(oldParts.key, config, oldParts.contexts)
  const { results: sourceResults, left } = await updateSourceFiles(source.renameInFile, {
    from: oldParts,
    to: newParts,
    isOldKey: key => key === oldParts.key || oldForms.test(key),
    hasOldKey: namespace => namespaceHasKey(namespaceKeyMap.get(namespace), oldParts, config),
    isGroup: namespace => {
      const keys = [...namespaceKeyMap.get(namespace) ?? []]
      return !keys.includes(oldParts.key) && keys.some(k => k.startsWith(`${oldParts.key}${config.extract.keySeparator ?? '.'}`))
    },
    toSegments: key => keyToSegments(key, config)
  }, config, dryRun, logger)

  // Update translation files
  const translationResults = await updateTranslationFiles(oldParts, newParts, config, dryRun, namespaceKeyMap, logger)

  const totalChanges = sourceResults.reduce((sum, r) => sum + r.changes, 0)

  if (!dryRun && totalChanges > 0) {
    logger.info('\n✨ Successfully renamed key!')
    logger.info(`   Old: "${oldKey}"`)
    logger.info(`   New: "${newKey}"`)

    // Show locize funnel after successful rename
    await printLocizeFunnel()
  } else if (totalChanges === 0 && left.length === 0) {
    logger.info(`\n⚠️  No usages found for "${oldKey}"`)
  }

  if (left.length > 0) {
    logger.warn(`\n⚠️  "${oldKey}" could not be renamed here, please check:`)
    for (const place of left) logger.warn(`   ${place}`)
  }

  return {
    success: true,
    sourceFiles: sourceResults,
    translationFiles: translationResults
  }
}

/**
 * Prints a promotional message for the locize rename/move workflow.
 * This message is shown after a successful key rename operation.
 */
async function printLocizeFunnel () {
  if (!(await shouldShowFunnel('rename-key'))) return

  console.log(styleText(['yellow', 'bold'], '\n💡 Tip: Managing translations across multiple projects?'))
  console.log('   With Locize, built by the i18next maintainers, you can rename, move,')
  console.log('   and copy translation keys directly in the web interface—no CLI needed.')
  console.log('   Perfect for collaboration with translators and managing complex')
  console.log('   refactoring across namespaces.')
  console.log(`   Learn more: ${styleText('cyan', 'https://www.locize.com/docs/how-can-a-segment-key-be-copied-moved-or-renamed')}`)

  return recordFunnelShown('rename-key')
}

interface KeyParts extends BaseKeyParts {
  /** The context values the code uses with the old key (`male` for `friend_male`) */
  contexts?: string[]
}

function parseKeyWithNamespace (key: string, config: I18nextToolkitConfig): KeyParts {
  const nsSeparator = config.extract.nsSeparator ?? ':'

  if (nsSeparator && key.includes(nsSeparator)) {
    const [ns, ...rest] = key.split(nsSeparator)
    return {
      namespace: ns,
      key: rest.join(nsSeparator),
      fullKey: key,
      explicitNamespace: true
    }
  }

  return {
    namespace: config.extract.defaultNS || 'translation',
    key,
    fullKey: key,
    explicitNamespace: false
  }
}

function validateKeys (oldKey: string, newKey: string, config: I18nextToolkitConfig): { valid: boolean; error?: string } {
  if (!oldKey || !oldKey.trim()) {
    return { valid: false, error: 'Old key cannot be empty' }
  }

  if (!newKey || !newKey.trim()) {
    return { valid: false, error: 'New key cannot be empty' }
  }

  if (oldKey === newKey) {
    return { valid: false, error: 'Old and new keys are identical' }
  }

  return { valid: true }
}

async function checkConflicts (newParts: KeyParts, config: I18nextToolkitConfig): Promise<string[]> {
  const conflicts: string[] = []
  const keySeparator = config.extract.keySeparator ?? '.'

  for (const locale of config.locales) {
    const outputPath = getOutputPath(config.extract.output, locale, newParts.namespace)
    const fullPath = resolve(process.cwd(), outputPath)

    try {
      const existingTranslations = await loadTranslationFile(fullPath)
      if (existingTranslations) {
        // Check for exact key match (nested or scalar)
        const value = getNestedValue(existingTranslations, newParts.key, keySeparator)
        if (value !== undefined) {
          conflicts.push(`${locale}:${newParts.fullKey}`)
        }

        // Check for plural form conflicts like "key2_one", "key2_other"
        for (const { flatKey } of findForms(existingTranslations, newParts.key, config, newParts.contexts)) {
          conflicts.push(`${locale}:${flatKey}`)
        }
      }
    } catch {
      // File doesn't exist, no conflict
    }
  }

  return conflicts
}

async function checkOldKeyExists (oldParts: KeyParts, config: I18nextToolkitConfig): Promise<boolean> {
  const keySeparator = config.extract.keySeparator ?? '.'

  for (const locale of config.locales) {
    const outputPath = getOutputPath(config.extract.output, locale, oldParts.namespace)
    const fullPath = resolve(process.cwd(), outputPath)

    try {
      const translations = await loadTranslationFile(fullPath)
      if (translations) {
        // Check for exact key match (nested or scalar)
        const val = getNestedValue(translations, oldParts.key, keySeparator)
        if (val !== undefined) return true

        // Check for plural forms like "key_one", "key_other"
        if (findForms(translations, oldParts.key, config, oldParts.contexts).length > 0) return true
      }
    } catch {
      // file missing — continue to next locale
    }
  }

  return false
}

async function buildNamespaceKeyMap (config: I18nextToolkitConfig): Promise<Map<string, Set<string>>> {
  // Map namespace -> set of flattened keys present in that namespace (union across locales)
  const map = new Map<string, Set<string>>()

  // glob each locale's files, so the namespace can be read from where the output template has it
  const files: Array<[string, string]> = []
  for (const locale of config.locales) {
    // glob expects unix-style
    for (const f of await glob(getOutputPath(config.extract.output, locale, '*').replace(/\\/g, '/'), { nodir: true })) {
      files.push([f, getNamespaceFromOutputPath(config.extract.output, locale, f)])
    }
  }
  const keySeparator = config.extract.keySeparator ?? '.'

  for (const [f, ns] of files) {
    try {
      const translations = await loadTranslationFile(resolve(process.cwd(), f))
      if (!translations) continue
      const set = map.get(ns) ?? new Set<string>()
      // flatten keys recursively
      const collect = (obj: any, prefix = '') => {
        if (typeof obj !== 'object' || obj === null) {
          // only add non-empty prefix (avoid adding '')
          if (prefix) set.add(prefix)
          return
        }
        for (const k of Object.keys(obj)) {
          const next = prefix ? `${prefix}${keySeparator}${k}` : k
          collect(obj[k], next)
        }
      }
      collect(translations, '')
      map.set(ns, set)
    } catch {
      // ignore unreadable files
    }
  }

  return map
}

/** Whether the flattened keys of a namespace have a key: itself, keys nested in it, or its plural and context forms. */
function namespaceHasKey (keys: Set<string> | undefined, { key, contexts }: KeyParts, config: I18nextToolkitConfig): boolean {
  if (!keys) return false
  const nestedPrefix = `${key}${String(config.extract.keySeparator ?? '.')}`
  const forms = formRegex(key, config, contexts)
  return keys.has(key) || [...keys].some(k => k.startsWith(nestedPrefix) || forms.test(k))
}

/** The segments a key is stored under: one for a flat key ("Loading...", or a natural-language key). */
function keyToSegments (key: string, config: I18nextToolkitConfig): string[] {
  const separator = newKeySeparatorOf(key, config)
  return separator === false ? [key] : key.split(separator)
}

/** The separator a new key is stored with, the way the extractor would store it, or `false` for a flat key. */
function newKeySeparatorOf (key: string, config: I18nextToolkitConfig): string | false {
  const keySeparator = config.extract.keySeparator ?? '.'
  const { nsSeparator } = config.extract
  return storedKeySeparator(key, keySeparator, naturalLanguageRegexFor(typeof nsSeparator === 'string' ? nsSeparator : ':', keySeparator))
}

async function updateSourceFiles (
  renameInFile: (file: string, code: string, rename: SourceRename, isDryRun: boolean) => RenamedSource,
  rename: SourceRename,
  config: I18nextToolkitConfig,
  dryRun: boolean,
  logger: Logger
): Promise<{ results: Array<{ path: string; changes: number }>; left: string[] }> {
  const defaultIgnore = ['node_modules/**']
  const userIgnore = Array.isArray(config.extract.ignore)
    ? config.extract.ignore
    : config.extract.ignore ? [config.extract.ignore] : []

  // glob accepts array of patterns; do not force cwd to avoid accidental path rewriting
  const sourceFiles = await glob(sourcePatterns(config), {
    ignore: [...defaultIgnore, ...userIgnore],
    nodir: true
  })

  const results: Array<{ path: string; changes: number }> = []
  const left: string[] = []

  // Nothing is written before all files are read: an error leaves no rename half done
  const renamed: Array<RenamedSource & { file: string }> = []
  for (const file of sourceFiles.sort()) {
    renamed.push({ file, ...renameInFile(file, await readFile(file, 'utf-8'), rename, dryRun) })
  }

  for (const { file, code: newCode, changes, left: leftInFile } of renamed) {
    left.push(...leftInFile)

    if (changes > 0) {
      if (!dryRun) {
        await writeFile(file, newCode, 'utf-8')
      }
      results.push({ path: file, changes })
      logger.info(`   ${dryRun ? '(dry-run) ' : ''}✓ ${file} (${changes} ${changes === 1 ? 'change' : 'changes'})`)
    }
  }

  if (results.length > 0) {
    logger.info(`\n📝 Source file changes: ${results.length} file${results.length === 1 ? '' : 's'}`)
  }

  return { results, left }
}

async function updateTranslationFiles (
  oldParts: KeyParts,
  newParts: KeyParts,
  config: I18nextToolkitConfig,
  dryRun: boolean,
  namespaceKeyMap: Map<string, Set<string>>,
  logger: Logger
): Promise<Array<{ path: string; updated: boolean }>> {
  const results: Array<{ path: string; updated: boolean }> = []
  const keySeparator = config.extract.keySeparator ?? '.'
  // Write the new key the way the extractor would store it (flat for "Loading..." or
  // natural-language keys), and remove the old one the way it is actually stored.
  const newKeySeparator = newKeySeparatorOf(newParts.key, config)
  const oldKeySeparatorIn = (translations: any): string | false =>
    Object.prototype.hasOwnProperty.call(translations, oldParts.key) ? false : keySeparator

  // Decide candidate namespaces to inspect:
  // - If the old key was explicitly namespaced in the CLI (oldParts.explicitNamespace),
  //   we only inspect that namespace.
  // - Otherwise, inspect every namespace that appears to contain the key (from namespaceKeyMap).
  const candidateNamespaces: string[] = []
  if (oldParts.explicitNamespace && oldParts.namespace) {
    candidateNamespaces.push(oldParts.namespace)
  } else {
    for (const [ns, set] of namespaceKeyMap.entries()) {
      if (namespaceHasKey(set, oldParts, config)) candidateNamespaces.push(ns)
    }
  }

  // if nothing found, nothing to do
  if (candidateNamespaces.length === 0) {
    return results
  }

  // Iterate each locale and each candidate source namespace found
  for (const locale of config.locales) {
    for (const ns of candidateNamespaces) {
      const oldOutputPath = getOutputPath(config.extract.output, locale, ns)
      const oldFullPath = resolve(process.cwd(), oldOutputPath)

      // When explicitly targeting a namespace in the CLI, always use that target.
      // When not explicit, keep keys in their current namespace (don't move them).
      const targetNamespace = (oldParts.explicitNamespace || newParts.explicitNamespace)
        ? newParts.namespace
        : ns

      const newOutputPath = getOutputPath(config.extract.output, locale, targetNamespace)
      const newFullPath = resolve(process.cwd(), newOutputPath)

      let oldTranslations: any
      let newTranslations: any

      try {
        oldTranslations = await loadTranslationFile(oldFullPath)
      } catch {}
      if (!oldTranslations) continue

      // 1) nested/exact path value (object or scalar) at the nested path
      const oldValue = getNestedValue(oldTranslations, oldParts.key, keySeparator)

      // 2) plural matches like `key_one`, `key_other` (top-level or nested)
      const flatPluralMatches = findForms(oldTranslations, oldParts.key, config, oldParts.contexts)
        .map(m => ({ ...m, value: getNestedValue(oldTranslations, m.flatKey, keySeparator) }))
      const deletePluralForm = (translations: any, flatKey: string) =>
        deleteNestedValue(translations, flatKey, Object.prototype.hasOwnProperty.call(translations, flatKey) ? false : keySeparator)

      // nothing found for this file/namespace
      if (oldValue === undefined && flatPluralMatches.length === 0) continue

      //
      // Handle flat plurals first (top-level underscore keys)
      //
      if (flatPluralMatches.length > 0) {
        if (ns === targetNamespace) {
          // rename in-place within same file
          for (const m of flatPluralMatches) {
            deletePluralForm(oldTranslations, m.flatKey)
            setNestedValue(oldTranslations, `${newParts.key}${m.suffix}`, m.value, newKeySeparator)
          }
          if (!dryRun) {
            const content = serializeTranslationFile(
              oldTranslations,
              config.extract.outputFormat ?? inferFormatFromPath(oldFullPath),
              config.extract.indentation
            )
            await writeFile(oldFullPath, content, 'utf-8')
          }
          results.push({ path: oldFullPath, updated: true })
          logger.info(`   ${dryRun ? '(dry-run) ' : ''}✓ ${oldFullPath}`)
        } else {
          // move them to the new namespace file
          for (const m of flatPluralMatches) deletePluralForm(oldTranslations, m.flatKey)

          if (!dryRun) {
            const contentOld = serializeTranslationFile(
              oldTranslations,
              config.extract.outputFormat ?? inferFormatFromPath(oldFullPath),
              config.extract.indentation
            )
            await writeFile(oldFullPath, contentOld, 'utf-8')
          }
          results.push({ path: oldFullPath, updated: true })
          logger.info(`   ${dryRun ? '(dry-run) ' : ''}✓ ${oldFullPath}`)

          try {
            newTranslations = await loadTranslationFile(newFullPath)
          } catch {}
          if (!newTranslations) newTranslations = {}

          for (const m of flatPluralMatches) {
            setNestedValue(newTranslations, `${newParts.key}${m.suffix}`, m.value, newKeySeparator)
          }

          if (!dryRun) {
            const contentNew = serializeTranslationFile(
              newTranslations,
              config.extract.outputFormat ?? inferFormatFromPath(newFullPath),
              config.extract.indentation
            )
            await writeFile(newFullPath, contentNew, 'utf-8')
          }
          results.push({ path: newFullPath, updated: true })
          logger.info(`   ${dryRun ? '(dry-run) ' : ''}✓ ${newFullPath}`)
        }
      }

      //
      // Handle nested/exact key
      //
      if (oldValue !== undefined) {
        if (ns === targetNamespace) {
          // rename within same file (nested)
          deleteNestedValue(oldTranslations, oldParts.key, oldKeySeparatorIn(oldTranslations))
          setNestedValue(oldTranslations, newParts.key, oldValue, newKeySeparator)
          if (!dryRun) {
            const content = serializeTranslationFile(
              oldTranslations,
              config.extract.outputFormat ?? inferFormatFromPath(oldFullPath),
              config.extract.indentation
            )
            await writeFile(oldFullPath, content, 'utf-8')
          }
          if (!results.find(r => r.path === oldFullPath)) {
            results.push({ path: oldFullPath, updated: true })
            logger.info(`   ${dryRun ? '(dry-run) ' : ''}✓ ${oldFullPath}`)
          }
        } else {
          // move nested value across namespaces
          const updatedOld = { ...oldTranslations }
          deleteNestedValue(updatedOld, oldParts.key, oldKeySeparatorIn(updatedOld))
          if (!dryRun) {
            const contentOld = serializeTranslationFile(
              updatedOld,
              config.extract.outputFormat ?? inferFormatFromPath(oldFullPath),
              config.extract.indentation
            )
            await writeFile(oldFullPath, contentOld, 'utf-8')
          }
          if (!results.find(r => r.path === oldFullPath)) {
            results.push({ path: oldFullPath, updated: true })
            logger.info(`   ${dryRun ? '(dry-run) ' : ''}✓ ${oldFullPath}`)
          }

          try {
            newTranslations = await loadTranslationFile(newFullPath)
          } catch {}
          if (!newTranslations) newTranslations = {}
          setNestedValue(newTranslations, newParts.key, oldValue, newKeySeparator)
          if (!dryRun) {
            const contentNew = serializeTranslationFile(
              newTranslations,
              config.extract.outputFormat ?? inferFormatFromPath(newFullPath),
              config.extract.indentation
            )
            await writeFile(newFullPath, contentNew, 'utf-8')
          }
          if (!results.find(r => r.path === newFullPath)) {
            results.push({ path: newFullPath, updated: true })
            logger.info(`   ${dryRun ? '(dry-run) ' : ''}✓ ${newFullPath}`)
          }
        }
      }
    }
  }

  if (results.length > 0) {
    logger.info(`\n📦 Translation file updates: ${results.length} file${results.length === 1 ? '' : 's'}`)
  }

  return results
}

function deleteNestedValue (obj: any, path: string, separator: string | boolean): void {
  if (separator === false) {
    delete obj[path]
    return
  }
  const keys = path.split(String(separator))
  function _delete (current: any, idx: number): boolean {
    const key = keys[idx]
    if (idx === keys.length - 1) {
      delete current[key]
    } else if (current[key]) {
      const shouldDelete = _delete(current[key], idx + 1)
      if (shouldDelete) {
        delete current[key]
      }
    }
    // Return true if current is now empty
    return typeof current === 'object' && current !== null && Object.keys(current).length === 0
  }
  _delete(obj, 0)
}
