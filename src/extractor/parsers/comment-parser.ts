import type { PluginContext, I18nextToolkitConfig, ExtractedKey } from '../../types.js'
import { safePluralRules } from '../../utils/plural-rules.js'
import { usesMessageFormat } from '../../utils/message-format.js'
import { globToRegex } from '../../utils/file-utils.js'

// Checks if a string looks like natural language (contains spaces, punctuation, etc.)
const naturalLanguageChars = /[ ,?!;]/
const looksLikeNaturalLanguage = (s: string) => naturalLanguageChars.test(s)

/**
 * Extracts translation keys from comments in source code using regex patterns.
 * Supports extraction from single-line (//) and multi-line comments.
 *
 * @param code - The source code to analyze
 * @param pluginContext - Context object with helper methods to add found keys
 * @param config - Configuration object containing extraction settings
 * @param scopeResolver - Function to resolve scope information for variables (optional)
 * @param keepPatterns - Collects the key patterns of commented template literals (optional)
 *
 * @example
 * ```typescript
 * const code = `
 *   // t('user.name', 'User Name')
 *   /* t('app.title', { defaultValue: 'My App', ns: 'common' }) *\/
 * `
 *
 * const context = createPluginContext(allKeys)
 * extractKeysFromComments(code, context, config, scopeResolver)
 * // Extracts: user.name and app.title with their respective settings
 * ```
 */
export function extractKeysFromComments (
  code: string,
  pluginContext: PluginContext,
  config: I18nextToolkitConfig,
  scopeResolver?: (varName: string) => { defaultNs?: string; keyPrefix?: string } | undefined,
  keepPatterns?: ExtractedKey[]
): void {
  // Hardcode the function name to 't' to prevent parsing other functions like 'test()'.
  const functionNameToFind = 't'

  // Use a reliable word boundary (\b) to match 't(...)' but not 'http.get(...)'.
  const keyRegex = new RegExp(`\\b${functionNameToFind}\\s*\\(\\s*(['"\`])(.*?)\\1`, 'g')

  // Prepare preservePatterns for filtering
  const rawPreservePatterns = config.extract.preservePatterns || []
  const preservePatterns = rawPreservePatterns.map(globToRegex)
  const nsSeparator = config.extract.nsSeparator ?? ':'

  const matchesPreserve = (key: string, ns?: string) => {
    // 1) regex-style matches (existing behavior)
    if (preservePatterns.some(re => re.test(key))) return true
    // 2) namespace:* style patterns => preserve entire namespace
    for (const rp of rawPreservePatterns) {
      if (typeof rp !== 'string') continue
      if (rp.endsWith(`${nsSeparator}*`)) {
        const nsPrefix = (typeof nsSeparator === 'string' && nsSeparator.length > 0)
          ? rp.slice(0, -(nsSeparator.length + 1))
          : rp.slice(0, -1)
        // support '*' as a wildcard namespace
        if (nsPrefix === '*' || (ns && nsPrefix === ns)) return true
      }
    }
    return false
  }

  const commentTexts = collectCommentTexts(code)

  for (const text of commentTexts) {
    let match: RegExpExecArray | null
    while ((match = keyRegex.exec(text)) !== null) {
      let key = match[2]

      // Validate that the key is not empty or whitespace-only
      if (!key || key.trim() === '') {
        continue // Skip empty keys
      }

      // `t(`QUARTER.${q}`)` cannot name its keys: it becomes the pattern `QUARTER.*`,
      // which keeps the existing keys it matches instead of adding a literal `${q}` (#304)
      const isPattern = match[1] === '`' && key.includes('${')
      if (isPattern) key = key.replace(/\$\{[^}]*\}/g, '*')

      // We'll check preservePatterns after namespace resolution below

      let ns: string | false | undefined
      const remainder = text.slice(match.index + match[0].length)

      const defaultValue = parseDefaultValueFromComment(remainder)
      const context = parseContextFromComment(remainder)
      const count = parseCountFromComment(remainder)
      const ordinal = parseOrdinalFromComment(remainder)

      // Check if key ends with _ordinal suffix (like in ast-visitors)
      let isOrdinalByKey = false
      const pluralSeparator = config.extract.pluralSeparator ?? '_'
      if (key.endsWith(`${pluralSeparator}ordinal`)) {
        isOrdinalByKey = true
        // Normalize the key by stripping the suffix
        key = key.slice(0, -(pluralSeparator.length + 7)) // Remove "_ordinal"

        // Validate that the key is still not empty after normalization
        if (!key || key.trim() === '') {
          continue // Skip keys that become empty after normalization
        }

        // Re-check preservePatterns after key normalization (will check namespace-aware helper)
        if (matchesPreserve(key, ns as string | undefined)) {
          continue // Skip normalized keys that match preserve patterns
        }
      }

      const isOrdinal = ordinal === true || isOrdinalByKey

      // 1. Check for namespace in options object first (e.g., { ns: 'common' })
      ns = parseNsFromComment(remainder)

      // 2. If not in options, check for separator in key (e.g., 'common:button.save')
      const nsSeparator = config.extract.nsSeparator ?? ':'
      if (!ns && nsSeparator && key.includes(nsSeparator)) {
        const parts = key.split(nsSeparator)

        // If the candidate namespace looks like natural language, don't split
        if (!looksLikeNaturalLanguage(parts[0])) {
          ns = parts.shift()
          key = parts.join(nsSeparator)

          // Validate that the key didn't become empty after namespace removal
          if (!key || key.trim() === '') {
            continue // Skip keys that become empty after namespace removal
          }

          // Re-check preservePatterns after namespace processing (namespace-aware)
          if (matchesPreserve(key, ns as string | undefined)) {
            continue // Skip processed keys that match preserve patterns
          }
        }
      }

      // 3. If no explicit namespace found, try to resolve from scope
      // This allows commented t() calls to inherit namespace from useTranslation scope
      if (!ns && scopeResolver) {
        const scopeInfo = scopeResolver('t')
        if (scopeInfo?.defaultNs) {
          ns = scopeInfo.defaultNs
        }
      }

      // Final preserve check for keys without prior namespace normalization
      if (matchesPreserve(key, ns as string | undefined)) {
        continue
      }

      // 4. Final fallback to configured default namespace
      if (!ns) ns = config.extract.defaultNS

      if (isPattern) {
        // ponytail: a pattern without any static segment (`${a}.${b}`) would keep the whole
        // namespace, so it is dropped
        const keySeparator = config.extract.keySeparator ?? '.'
        const staticPart = key.replace(/\*/g, '')
        if (keySeparator === false ? staticPart : staticPart.split(keySeparator).some(Boolean)) keepPatterns?.push({ key, ns })
        continue
      }

      // 5. Handle context and count combinations based on disablePlurals setting
      if (usesMessageFormat(config)) {
        // ICU and MF2 keep plurals and selects inside one message
        pluginContext.addKey({ key, ns, defaultValue: defaultValue ?? key })
      } else if (config.extract.disablePlurals) {
        // When plurals are disabled, ignore count for key generation. We still
        // tag the key with `hasCount` (when a count was present) so `status` can
        // recognise it as count-driven; file generation ignores the flag under
        // disablePlurals (see translation-manager).
        const countMeta = count ? { hasCount: true, isOrdinal } : {}
        if (context) {
          // Only generate context variants (no base key when context is static)
          pluginContext.addKey({ key: `${key}_${context}`, ns, defaultValue: defaultValue ?? key, ...countMeta })
        } else {
          // Simple key (ignore count)
          pluginContext.addKey({ key, ns, defaultValue: defaultValue ?? key, ...countMeta })
        }
      } else {
        // Original plural handling logic when plurals are enabled
        if (context && count) {
          // Generate context+plural combinations
          generateContextPluralKeys(key, defaultValue ?? key, ns, context, pluginContext, config, isOrdinal)

          // Only generate base plural forms if generateBasePluralForms is not disabled
          const shouldGenerateBaseForms = config.extract?.generateBasePluralForms !== false
          if (shouldGenerateBaseForms) {
            generatePluralKeys(key, defaultValue ?? key, ns, pluginContext, config, isOrdinal)
          }
        } else if (context) {
          // Just context variants
          pluginContext.addKey({ key, ns, defaultValue: defaultValue ?? key })
          pluginContext.addKey({ key: `${key}_${context}`, ns, defaultValue: defaultValue ?? key })
        } else if (count) {
          // Just plural variants
          generatePluralKeys(key, defaultValue ?? key, ns, pluginContext, config, isOrdinal)
        } else {
          // Simple key
          pluginContext.addKey({ key, ns, defaultValue: defaultValue ?? key })
        }
      }
    }
  }
}

/**
 * Generates plural keys for a given base key
 */
function generatePluralKeys (
  key: string,
  defaultValue: string,
  ns: string | false | undefined,
  pluginContext: PluginContext,
  config: I18nextToolkitConfig,
  isOrdinal = false
): void {
  try {
    const type = isOrdinal ? 'ordinal' : 'cardinal'

    // Generate plural forms for ALL target languages to ensure we have all necessary keys
    const allPluralCategories = new Set<string>()

    for (const locale of config.locales) {
      try {
        const pluralRules = safePluralRules(locale, { type })
        const categories = pluralRules.resolvedOptions().pluralCategories
        categories.forEach(cat => allPluralCategories.add(cat))
      } catch (e) {
        // If a locale is invalid, fall back to English rules
        const englishRules = safePluralRules('en', { type })
        const categories = englishRules.resolvedOptions().pluralCategories
        categories.forEach(cat => allPluralCategories.add(cat))
      }
    }

    const pluralCategories = Array.from(allPluralCategories).sort()
    const pluralSeparator = config.extract.pluralSeparator ?? '_'

    // If the only plural category is "other", prefer emitting the base key instead of "key_other"
    // (cardinals only, see call-expression-handler)
    if (!isOrdinal && pluralCategories.length === 1 && pluralCategories[0] === 'other') {
      // Emit base key only
      pluginContext.addKey({
        key,
        ns,
        defaultValue,
        hasCount: true
      })
      return
    }

    // Generate keys for each plural category
    for (const category of pluralCategories) {
      const finalKey = isOrdinal
        ? `${key}${pluralSeparator}ordinal${pluralSeparator}${category}`
        : `${key}${pluralSeparator}${category}`

      pluginContext.addKey({
        key: finalKey,
        ns,
        defaultValue,
        hasCount: true,
        isOrdinal
      })
    }
  } catch (e) {
    // Fallback if Intl API fails
    pluginContext.addKey({ key, ns, defaultValue })
  }
}

/**
 * Generates context + plural combination keys
 */
function generateContextPluralKeys (
  key: string,
  defaultValue: string,
  ns: string | false | undefined,
  context: string,
  pluginContext: PluginContext,
  config: I18nextToolkitConfig,
  isOrdinal = false
): void {
  try {
    const type = isOrdinal ? 'ordinal' : 'cardinal'

    // Generate plural forms for ALL target languages to ensure we have all necessary keys
    const allPluralCategories = new Set<string>()

    for (const locale of config.locales) {
      try {
        const pluralRules = safePluralRules(locale, { type })
        const categories = pluralRules.resolvedOptions().pluralCategories
        categories.forEach(cat => allPluralCategories.add(cat))
      } catch (e) {
        // If a locale is invalid, fall back to English rules
        const englishRules = safePluralRules(config.extract.primaryLanguage || 'en', { type })
        const categories = englishRules.resolvedOptions().pluralCategories
        categories.forEach(cat => allPluralCategories.add(cat))
      }
    }

    const pluralCategories = Array.from(allPluralCategories).sort()
    const pluralSeparator = config.extract.pluralSeparator ?? '_'

    // Generate keys for each context + plural combination
    for (const category of pluralCategories) {
      const finalKey = isOrdinal
        ? `${key}_${context}${pluralSeparator}ordinal${pluralSeparator}${category}`
        : `${key}_${context}${pluralSeparator}${category}`

      pluginContext.addKey({
        key: finalKey,
        ns,
        defaultValue,
        hasCount: true,
        isOrdinal
      })
    }
  } catch (e) {
    // Fallback if Intl API fails
    pluginContext.addKey({ key: `${key}_${context}`, ns, defaultValue })
  }
}

// An option of the object after the key, matched by its whole name, quoted or not, so `discount` is not
// `count` and `subcontext` is not `context`. Group 1 is the quote around the name, the value's groups follow.
const optionRegex = (name: string, value: string): RegExp =>
  new RegExp(`^\\s*,\\s*\\{(?:[^}]*[,\\s])?(['"]?)${name}\\1\\s*:\\s*${value}`)
const stringValue = '([\'"])(.*?)\\2'
const defaultValueOption = optionRegex('defaultValue', stringValue)
const nsOption = optionRegex('ns', stringValue)
const contextOption = optionRegex('context', stringValue)
const countOption = optionRegex('count', '(\\d+)')
const ordinalOption = optionRegex('ordinal', '(true|false)')

/**
 * Parses default value from the remainder of a comment after a translation function call.
 * Supports both string literals and object syntax with defaultValue property.
 *
 * @param remainder - The remaining text after the translation key
 * @returns The parsed default value or undefined if none found
 *
 * @internal
 */
function parseDefaultValueFromComment (remainder: string): string | undefined {
  // Simple string default: , 'VALUE' or , "VALUE"
  const dvString = /^\s*,\s*(['"])(.*?)\1/.exec(remainder)
  if (dvString) return dvString[2]

  // Object with defaultValue: , { defaultValue: 'VALUE', ... }
  const dvObj = defaultValueOption.exec(remainder)
  if (dvObj) return dvObj[3]

  return undefined
}

/**
 * Parses namespace from the remainder of a comment after a translation function call.
 * Looks for namespace specified in options object syntax.
 *
 * @param remainder - The remaining text after the translation key
 * @returns The parsed namespace or undefined if none found
 *
 * @internal
 */
function parseNsFromComment (remainder: string): string | undefined {
  // Look for ns in an options object, e.g., { ns: 'common' }
  const nsObj = nsOption.exec(remainder)
  if (nsObj) return nsObj[3]

  return undefined
}

/**
 * Collects all comment texts from source code, both single-line and multi-line.
 * Deduplicates comments to avoid processing the same text multiple times.
 *
 * @param src - The source code to extract comments from
 * @returns Array of unique comment text content
 *
 * @internal
 */
function collectCommentTexts (src: string): string[] {
  const texts: string[] = []
  const seen = new Set<string>()

  const commentRegex = /\/\/(.*)|\/\*([\s\S]*?)\*\//g
  let cmatch: RegExpExecArray | null
  while ((cmatch = commentRegex.exec(src)) !== null) {
    // Strip fenced code blocks (```…```) from doc comments: they are usage
    // examples, not real call sites, and would otherwise pollute the default namespace.
    const content = (cmatch[1] ?? cmatch[2]).replace(/```[\s\S]*?```/g, '')
    const s = content.trim()
    if (s && !seen.has(s)) {
      seen.add(s)
      texts.push(s)
    }
  }

  return texts
}

/**
 * Parses context from the remainder of a comment after a translation function call.
 * Looks for context specified in options object syntax.
 *
 * @param remainder - The remaining text after the translation key
 * @returns The parsed context value or undefined if none found
 *
 * @internal
 */
function parseContextFromComment (remainder: string): string | undefined {
  // Look for context in an options object, e.g., { context: 'male' }
  const contextObj = contextOption.exec(remainder)
  if (contextObj) return contextObj[3]

  return undefined
}

/**
 * Parses count from the remainder of a comment after a translation function call.
 * Looks for count specified in options object syntax.
 *
 * @param remainder - The remaining text after the translation key
 * @returns The parsed count value or undefined if none found
 *
 * @internal
 */
function parseCountFromComment (remainder: string): number | undefined {
  // Look for count in an options object, e.g., { count: 1 }
  const countObj = countOption.exec(remainder)
  if (countObj) return parseInt(countObj[2], 10)

  return undefined
}

/**
 * Parses ordinal flag from the remainder of a comment after a translation function call.
 * Looks for ordinal specified in options object syntax.
 *
 * @param remainder - The remaining text after the translation key
 * @returns The parsed ordinal value or undefined if none found
 *
 * @internal
 */
function parseOrdinalFromComment (remainder: string): boolean | undefined {
  // Look for ordinal in an options object, e.g., { ordinal: true }
  const ordinalObj = ordinalOption.exec(remainder)
  if (ordinalObj) return ordinalObj[2] === 'true'

  return undefined
}
