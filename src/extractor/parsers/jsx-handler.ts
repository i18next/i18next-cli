import type { Expression, JSXElement, JSXElementChild, ModuleItem, ObjectExpression } from '@swc/core'
import type { PluginContext, I18nextToolkitConfig, ExtractedKey, ScopeInfo } from '../../types.js'
import { ExpressionResolver } from './expression-resolver.js'
import { safePluralRules } from '../../utils/plural-rules.js'
import { extractFromTransComponent, extractFromIcuTrans, extractFromIcuMacro, type IcuMacroComponent } from './jsx-parser.js'
import { usesMessageFormat } from '../../utils/message-format.js'
import { getObjectPropValue, isSimpleTemplateLiteral, lineColumnFromOffset, unwrapParens } from './ast-utils.js'
import { applySelectorNsRewrite } from './call-expression-handler.js'

// Checks if a string looks like natural language (contains spaces, punctuation, etc.)
const naturalLanguageChars = /[ ,?!;]/
const looksLikeNaturalLanguage = (s: string) => naturalLanguageChars.test(s)

// react-i18next's exports of the IcuTrans component (IcuTransWithoutContext is the one for React Server Components)
const ICU_TRANS_EXPORTS = ['IcuTrans', 'IcuTransWithoutContext']

export class JSXHandler {
  private config: Omit<I18nextToolkitConfig, 'plugins'>
  private pluginContext: PluginContext
  private expressionResolver: ExpressionResolver
  private getCurrentFile: () => string
  private getCurrentCode: () => string
  /** local name -> component, for the components the current file imports from react-i18next/icu.macro */
  private icuMacroComponents = new Map<string, IcuMacroComponent>()
  /** the names IcuTrans is used under in the current file */
  private icuTransNames = new Set(ICU_TRANS_EXPORTS)
  /** the names react-i18next's `<Translation>` render prop is used under in the current file: never a Trans */
  private translationRenderPropNames = new Set<string>()
  /** the <Trans> elements in the case props of a macro <Plural> or <Select>, which belong to its message */
  private consumedByMacro = new WeakSet<object>()

  constructor (
    config: Omit<I18nextToolkitConfig, 'plugins'>,
    pluginContext: PluginContext,
    expressionResolver: ExpressionResolver,
    getCurrentFile: () => string,
    getCurrentCode: () => string
  ) {
    this.config = config
    this.pluginContext = pluginContext
    this.expressionResolver = expressionResolver
    this.getCurrentFile = getCurrentFile
    this.getCurrentCode = getCurrentCode
  }

  /**
   * Records the local names the current file imports the components of `react-i18next/icu.macro`
   * (`Trans`, `Plural`, `Select`, `SelectOrdinal`) and `IcuTrans` / `IcuTransWithoutContext` under,
   * so `import { IcuTrans as T }` and `import { Trans } from 'react-i18next/icu.macro'` are recognized.
   */
  setReactI18nextImports (body: ModuleItem[]): void {
    this.icuMacroComponents = new Map()
    this.icuTransNames = new Set(ICU_TRANS_EXPORTS)
    this.translationRenderPropNames = new Set()
    for (const item of body) {
      if (item.type !== 'ImportDeclaration') continue
      // `<Translation>` renders a function; listing it in `transComponents` (as older examples did)
      // read its function child as Trans children and wrote the key `<0></0>`
      if (/^(react|next)-i18next(\/|$)/.test(item.source.value)) {
        for (const specifier of item.specifiers) {
          if (specifier.type === 'ImportSpecifier' && (specifier.imported?.value ?? specifier.local.value) === 'Translation') {
            this.translationRenderPropNames.add(specifier.local.value)
          }
        }
      }
      const isMacro = /^react-i18next\/icu\.macro(\.js)?$/.test(item.source.value)
      if (!isMacro && !/^react-i18next(\/|$)/.test(item.source.value)) continue
      for (const specifier of item.specifiers) {
        if (specifier.type !== 'ImportSpecifier') continue
        const imported = specifier.imported?.value ?? specifier.local.value
        if (isMacro && (imported === 'Trans' || imported === 'Plural' || imported === 'Select' || imported === 'SelectOrdinal')) {
          this.icuMacroComponents.set(specifier.local.value, imported)
        } else if (!isMacro && ICU_TRANS_EXPORTS.includes(imported)) {
          this.icuTransNames.add(specifier.local.value)
        }
      }
    }
  }

  /**
   * Computes line and column from a node's normalised span.
   * SWC spans are normalised to file-relative offsets after parsing,
   * so we can use them directly.
   */
  private getLocationFromNode (node: any): { line: number, column: number } | undefined {
    if (!node?.span || typeof node.span.start !== 'number') return undefined
    return lineColumnFromOffset(this.getCurrentCode(), node.span.start)
  }

  /**
   * Emits an error for `<Trans>` children that the serializer cannot turn
   * into the string react-i18next builds at runtime:
   *
   * - `{name}` (a bare identifier): react-i18next inlines the value, but the
   *   extractor serialises the identifier name as `{{name}}`.
   * - `{table.name}`, `{fn()}`, `` {`a ${b}`} `` and any other expression
   *   (the fallback in `swcExpressionToReactNode`): react-i18next inlines the
   *   value, but the extractor emits an empty `<1></1>` placeholder.
   *
   * Either way the extracted key never matches the runtime key. The fix is
   * the `{{name}}` / `{{name: table.name}}` object form, which both sides
   * serialise as `{{name}}`; react-i18next reads the value from that object
   * child, so no `values` prop is needed.
   *
   * We keep the existing extraction behaviour so projects that already rely
   * on the `{{name}}` output (with a matching `values` prop) aren't broken,
   * and instead surface a diagnostic pointing users at the runtime mismatch.
   * Emitted via `logger.error` with an `Error:` prefix so build tooling that
   * watches for errors (see #200) can treat this as fatal if desired.
   */
  private warnOnUnrepresentableTransChildren (node: JSXElement, elementName: string): void {
    const code = this.getCurrentCode()
    const emit =
      (this.pluginContext as any)?.logger?.error?.bind((this.pluginContext as any).logger) ??
      console.error.bind(console)

    const check = (expr: Expression | undefined, span: { start: number }): void => {
      const inner = this.unwrapExpression(expr)
      if (!inner) return
      switch (inner.type) {
        // The shapes swcExpressionToReactNode serialises faithfully.
        case 'StringLiteral':
        case 'ObjectExpression':
          return
        case 'TemplateLiteral':
          if (isSimpleTemplateLiteral(inner)) return
          break
        case 'ConditionalExpression':
          check(inner.consequent, span)
          check(inner.alternate, span)
          return
      }
      const { span: s } = inner as any // ponytail: JSXMemberExpression lacks span in the SWC union; real children always have one
      const text = code.slice(s.start, s.end)
      const isIdentifier = inner.type === 'Identifier'
      const produced = isIdentifier ? `"{{${text}}}"` : 'an empty "<1></1>" placeholder'
      const name = inner.type === 'MemberExpression' && inner.property.type === 'Identifier' ? inner.property.value : 'value'
      const suggestion = isIdentifier ? `{{${text}}}` : `{{${name}: ${text}}}`
      const loc = lineColumnFromOffset(code, span.start)
      const where = loc
        ? `${this.getCurrentFile()}:${loc.line}:${loc.column}`
        : this.getCurrentFile()
      emit(`Error: <${elementName}> child {${text}} at ${where} won't match at runtime: react-i18next inlines the value, but extraction produces ${produced}. Use ${suggestion} (double braces) for interpolation.`)
    }

    const visit = (children: JSXElementChild[]): void => {
      for (const child of children) {
        if (child.type === 'JSXExpressionContainer') {
          if (child.expression.type !== 'JSXEmptyExpression') check(child.expression, child.span)
        } else if (child.type === 'JSXElement' || child.type === 'JSXFragment') {
          visit(child.children)
        }
      }
    }
    visit(node.children)
  }

  /**
   * Unwraps TS type-assertion and parenthesis wrappers so we can inspect the
   * underlying expression type (mirrors behaviour in jsx-parser).
   */
  private unwrapExpression (expr: Expression | undefined): Expression | undefined {
    if (!expr) return expr
    if (expr.type === 'TsAsExpression' || expr.type === 'TsSatisfiesExpression') {
      return this.unwrapExpression(expr.expression as Expression)
    }
    if (expr.type === 'ParenthesisExpression') {
      return this.unwrapExpression(expr.expression as Expression)
    }
    return expr
  }

  /**
   * Processes JSX elements to extract translation keys from Trans components.
   *
   * Identifies configured Trans components and delegates to the JSX parser
   * for complex children serialization and attribute extraction.
   *
   * @param node - JSX element node to process
   * @param getScopeInfo - Function to retrieve scope information for variables
   */
  handleJSXElement (node: JSXElement, getScopeInfo: (name: string) => ScopeInfo | undefined): void {
    if (this.consumedByMacro.has(node)) return
    const elementName = this.getElementName(node)
    const macroComponent = elementName ? this.icuMacroComponents.get(elementName) : undefined
    if (macroComponent && macroComponent !== 'Trans') {
      for (const attr of node.opening.attributes ?? []) {
        if (attr.type === 'JSXAttribute' && attr.value?.type === 'JSXExpressionContainer') this.consumedByMacro.add(attr.value.expression)
      }
    }
    const isIcuTrans = !!elementName && this.icuTransNames.has(elementName)
    if (elementName && this.translationRenderPropNames.has(elementName)) return

    if (elementName && (macroComponent || isIcuTrans || (this.config.extract.transComponents || ['Trans']).includes(elementName))) {
      // the macro writes {name} on purpose, so only plain <Trans> gets the {{name}} advice
      if (!macroComponent && !isIcuTrans) this.warnOnUnrepresentableTransChildren(node, elementName)

      let extractedAttributes: ReturnType<typeof extractFromTransComponent> | null = null

      try {
        extractedAttributes = macroComponent
          ? extractFromIcuMacro(node, macroComponent)
          : isIcuTrans
            ? extractFromIcuTrans(node)
            : extractFromTransComponent(node, this.config as any)
      } catch (err) {
        const loc = this.getLocationFromNode(node)
        const where = loc
          ? `${this.getCurrentFile()}:${loc.line}:${loc.column}`
          : this.getCurrentFile()

        const message =
          err instanceof Error
            ? err.message
            : (typeof err === 'string' ? err : '') || String(err)

        // Prefer any logger that might exist on pluginContext, else fall back to console.
        const warn =
          (this.pluginContext as any)?.logger?.warn?.bind((this.pluginContext as any).logger) ??
          console.warn.bind(console)

        warn(`Failed to extract <${elementName}> at ${where}`)
        warn(`  ${message}`)

        // IMPORTANT: do not rethrow; keep visiting the rest of the file
        return
      }

      const keysToProcess: string[] = []

      if (extractedAttributes) {
        if (extractedAttributes.keyExpression) {
          const keyValues = this.expressionResolver.resolvePossibleKeyStringValues(extractedAttributes.keyExpression)
          keysToProcess.push(...keyValues)
        } else {
          keysToProcess.push(extractedAttributes.serializedChildren)
        }

        let extractedKeys: ExtractedKey[]

        const { optionsNode, defaultValue, defaultValueSource, isOrdinal, serializedChildren } = extractedAttributes
        // ICU and MF2 keep plurals and selects inside one message: no context or plural keys
        const plainMessage = usesMessageFormat(this.config)
        const contextExpression = plainMessage ? undefined : extractedAttributes.contextExpression
        const hasCount = !plainMessage && extractedAttributes.hasCount

        // Extract location information using the helper method
        const location = this.getLocationFromNode(node)
        const locations = location
          ? [{
              file: this.getCurrentFile(),
              line: location.line,
              column: location.column
            }]
          : undefined

        // If ns is not explicitly set on the component, try to find it from the key
        // or the `t` prop
        if (!extractedAttributes.ns) {
          const tProp = node.opening.attributes?.find(
            attr =>
              attr.type === 'JSXAttribute' &&
              attr.name.type === 'Identifier' &&
              attr.name.value === 't'
          )

          // Check if the prop value is an identifier (e.g., t={t})
          const scopeInfo =
            tProp?.type === 'JSXAttribute' &&
            tProp.value?.type === 'JSXExpressionContainer' &&
            tProp.value.expression.type === 'Identifier'
              ? getScopeInfo(tProp.value.expression.value)
              : undefined

          // Trans leaves a selector key to the `t` prop, which routes it into the
          // hook's other namespaces like t() does (react-i18next#1933)
          const isSelector = !!extractedAttributes.keyExpression &&
            unwrapParens(extractedAttributes.keyExpression).type === 'ArrowFunctionExpression'

          extractedKeys = keysToProcess.map(key => {
            if (isSelector) key = applySelectorNsRewrite(key, scopeInfo, this.config)
            const nsSeparator = this.config.extract.nsSeparator ?? ':'
            let ns: string | undefined

            // If the key contains a namespace separator, it takes precedence
            // over the default t ns value
            if (nsSeparator && key.includes(nsSeparator)) {
              const parts = key.split(nsSeparator)
              if (!looksLikeNaturalLanguage(parts[0])) {
                ns = parts.shift()
                key = parts.join(nsSeparator)
              }
            }

            return {
              key,
              ns,
              defaultValue: defaultValue === undefined ? key : defaultValue || serializedChildren,
              defaultValueSource,
              hasCount,
              isOrdinal,
              explicitDefault: extractedAttributes.explicitDefault,
              locations
            }
          })

          if (scopeInfo) {
            if (scopeInfo.defaultNs) {
              // One copy per namespace when the hook's ns was a conditional (#299)
              const scopeNamespaces = [scopeInfo.defaultNs, ...(scopeInfo.altNs ?? [])]
              extractedKeys = extractedKeys.flatMap(key =>
                key.ns ? [key] : scopeNamespaces.map(ns => ({ ...key, ns }))
              )
            }

            // APPLY keyPrefix from useTranslation to Trans component keys
            if (scopeInfo?.keyPrefix) {
              const keySeparator = this.config.extract.keySeparator ?? '.'
              for (const ek of extractedKeys) {
                // only apply prefix to keys that don't already contain a namespace (ek.key is already namespace-stripped)
                let finalKey = ek.key
                if (keySeparator !== false) {
                  if (String(scopeInfo.keyPrefix).endsWith(String(keySeparator))) {
                    finalKey = `${scopeInfo.keyPrefix}${finalKey}`
                  } else {
                    finalKey = `${scopeInfo.keyPrefix}${keySeparator}${finalKey}`
                  }
                } else {
                  finalKey = `${scopeInfo.keyPrefix}${finalKey}`
                }

                // validate result does not create empty segments (robustness)
                if (keySeparator !== false) {
                  const segments = String(finalKey).split(String(keySeparator))
                  if (segments.some(segment => segment.trim() === '')) {
                    // this.logger?.warn?.(`Skipping applying keyPrefix due to empty segment: keyPrefix='${scopeInfo.keyPrefix}', key='${ek.key}'`)
                    continue
                  }
                }

                ek.key = finalKey
              }
            }
          }
        } else {
          const { ns } = extractedAttributes
          extractedKeys = keysToProcess.map(key => {
            return {
              key,
              ns,
              defaultValue: defaultValue === undefined ? key : defaultValue || serializedChildren,
              defaultValueSource,
              hasCount,
              isOrdinal,
              locations
            }
          })
        }

        extractedKeys.forEach(key => {
          // Apply defaultNS from config if no namespace was found on the component and
          // the key does not contain a namespace prefix
          if (!key.ns) {
            key.ns = this.config.extract.defaultNS
          }
        })

        // Handle the combination of context and count
        if (contextExpression && hasCount) {
          // Check if plurals are disabled
          if (this.config.extract.disablePlurals) {
            // When plurals are disabled, treat count as a regular option
            // Still handle context normally
            const contextValues = this.expressionResolver.resolvePossibleContextStringValues(contextExpression)
            const contextSeparator = this.config.extract.contextSeparator ?? '_'

            if (contextValues.length > 0) {
              // For static context (string literal), only add context variants
              if (contextExpression.type === 'StringLiteral') {
                for (const context of contextValues) {
                  for (const extractedKey of extractedKeys) {
                    const contextKey = `${extractedKey.key}${contextSeparator}${context}`
                    this.pluginContext.addKey({
                      key: contextKey,
                      ns: extractedKey.ns,
                      defaultValue: extractedKey.defaultValue,
                      defaultValueSource: extractedKey.defaultValueSource,
                      explicitDefault: extractedKey.explicitDefault,
                      locations: extractedKey.locations,
                      contextBaseKey: extractedKey.key
                    })
                  }
                }
              } else {
                // For dynamic context, add both base and context variants
                extractedKeys.forEach(extractedKey => {
                  this.pluginContext.addKey({
                    key: extractedKey.key,
                    ns: extractedKey.ns,
                    defaultValue: extractedKey.defaultValue,
                    defaultValueSource: extractedKey.defaultValueSource,
                    explicitDefault: extractedKey.explicitDefault,
                    locations: extractedKey.locations,
                    keyAcceptingContext: extractedKey.key
                  })
                })
                for (const context of contextValues) {
                  for (const extractedKey of extractedKeys) {
                    const contextKey = `${extractedKey.key}${contextSeparator}${context}`
                    this.pluginContext.addKey({
                      key: contextKey,
                      ns: extractedKey.ns,
                      defaultValue: extractedKey.defaultValue,
                      defaultValueSource: extractedKey.defaultValueSource,
                      explicitDefault: extractedKey.explicitDefault,
                      locations: extractedKey.locations,
                      contextBaseKey: extractedKey.key
                    })
                  }
                }
              }
            } else {
              // Fallback to just base keys if context resolution fails
              extractedKeys.forEach(extractedKey => {
                this.pluginContext.addKey({
                  key: extractedKey.key,
                  ns: extractedKey.ns,
                  defaultValue: extractedKey.defaultValue,
                  defaultValueSource: extractedKey.defaultValueSource,
                  explicitDefault: extractedKey.explicitDefault,
                  locations: extractedKey.locations,
                  keyAcceptingContext: extractedKey.key
                })
              })
            }
          } else {
            // Original plural handling logic when plurals are enabled
            // Find isOrdinal prop on the <Trans> component
            const ordinalAttr = node.opening.attributes?.find(
              (attr) =>
                attr.type === 'JSXAttribute' &&
                attr.name.type === 'Identifier' &&
                attr.name.value === 'ordinal'
            )
            const isOrdinal = !!ordinalAttr

            const contextValues = this.expressionResolver.resolvePossibleContextStringValues(contextExpression)
            const contextSeparator = this.config.extract.contextSeparator ?? '_'

            // Generate all combinations of context and plural forms
            if (contextValues.length > 0) {
              // Generate base plural forms (no context) - these also accept context
              if (this.config.extract.generateBasePluralForms !== false) {
                extractedKeys.forEach(extractedKey => this.generatePluralKeysForTrans(extractedKey.key, extractedKey.defaultValue, extractedKey.ns, isOrdinal, optionsNode, undefined, extractedKey.locations, extractedKey.key, extractedKey.defaultValueSource))
              }

              // Generate context + plural combinations
              for (const context of contextValues) {
                for (const extractedKey of extractedKeys) {
                  const contextKey = `${extractedKey.key}${contextSeparator}${context}`
                  // The base key that accepts context is extractedKey.key (without the context suffix)
                  this.generatePluralKeysForTrans(contextKey, extractedKey.defaultValue, extractedKey.ns, isOrdinal, optionsNode, extractedKey.explicitDefault, extractedKey.locations, extractedKey.key, extractedKey.defaultValueSource)
                }
              }
            } else {
              // Fallback to just plural forms if context resolution fails
              extractedKeys.forEach(extractedKey => this.generatePluralKeysForTrans(extractedKey.key, extractedKey.defaultValue, extractedKey.ns, isOrdinal, optionsNode, extractedKey.explicitDefault, extractedKey.locations, undefined, extractedKey.defaultValueSource))
            }
          }
        } else if (contextExpression) {
          const contextValues = this.expressionResolver.resolvePossibleContextStringValues(contextExpression)
          const contextSeparator = this.config.extract.contextSeparator ?? '_'

          if (contextValues.length > 0) {
            // Add context variants
            for (const context of contextValues) {
              for (const { key, ns, defaultValue, defaultValueSource, explicitDefault, locations } of extractedKeys) {
                this.pluginContext.addKey({
                  key: `${key}${contextSeparator}${context}`,
                  ns,
                  defaultValue,
                  defaultValueSource,
                  explicitDefault,
                  locations,
                  contextBaseKey: key,
                })
              }
            }
            // Only add the base key as a fallback if the context is dynamic (i.e., not a simple string).
            if (contextExpression.type !== 'StringLiteral') {
              extractedKeys.forEach(extractedKey => {
                this.pluginContext.addKey({
                  key: extractedKey.key,
                  ns: extractedKey.ns,
                  defaultValue: extractedKey.defaultValue,
                  defaultValueSource: extractedKey.defaultValueSource,
                  explicitDefault: extractedKey.explicitDefault,
                  locations: extractedKey.locations,
                  keyAcceptingContext: extractedKey.key
                })
              })
            }
          } else {
            // If no context values were resolved, just add base keys
            extractedKeys.forEach(extractedKey => {
              this.pluginContext.addKey({
                key: extractedKey.key,
                ns: extractedKey.ns,
                defaultValue: extractedKey.defaultValue,
                defaultValueSource: extractedKey.defaultValueSource,
                explicitDefault: extractedKey.explicitDefault,
                locations: extractedKey.locations,
                keyAcceptingContext: extractedKey.key
              })
            })
          }
        } else if (hasCount) {
          // Check if plurals are disabled
          if (this.config.extract.disablePlurals) {
            // When plurals are disabled, just add the base keys (no plural forms).
            // We keep `hasCount` so `status` recognises the key as count-driven and
            // accepts the file's plural variants (or bare key); file generation
            // ignores it under disablePlurals (see translation-manager).
            extractedKeys.forEach(extractedKey => {
              this.pluginContext.addKey({
                key: extractedKey.key,
                ns: extractedKey.ns,
                defaultValue: extractedKey.defaultValue,
                defaultValueSource: extractedKey.defaultValueSource,
                explicitDefault: extractedKey.explicitDefault,
                hasCount: true,
                locations: extractedKey.locations
              })
            })
          } else {
            // Original plural handling logic when plurals are enabled
            // Find isOrdinal prop on the <Trans> component
            const ordinalAttr = node.opening.attributes?.find(
              (attr) =>
                attr.type === 'JSXAttribute' &&
                attr.name.type === 'Identifier' &&
                attr.name.value === 'ordinal'
            )
            const isOrdinal = !!ordinalAttr

            extractedKeys.forEach(extractedKey => this.generatePluralKeysForTrans(extractedKey.key, extractedKey.defaultValue, extractedKey.ns, isOrdinal, optionsNode, extractedKey.explicitDefault, extractedKey.locations, undefined, extractedKey.defaultValueSource))
          }
        } else {
          // No count or context - just add the base keys
          extractedKeys.forEach(extractedKey => {
            this.pluginContext.addKey({
              key: extractedKey.key,
              ns: extractedKey.ns,
              defaultValue: extractedKey.defaultValue,
              defaultValueSource: extractedKey.defaultValueSource,
              explicitDefault: extractedKey.explicitDefault,
              locations: extractedKey.locations
            })
          })
        }
      }
    }
  }

  /**
   * Generates plural keys for Trans components, with support for tOptions plural defaults.
   *
   * @param key - Base key name for pluralization
   * @param defaultValue - Default value for the keys
   * @param ns - Namespace for the keys
   * @param isOrdinal - Whether to generate ordinal plural forms
   * @param optionsNode - Optional tOptions object expression for plural-specific defaults
   * @param explicitDefaultFromSource - Whether the default was explicitly provided
   * @param locations - Source location information for this key
   * @param keyAcceptingContext - The base key that accepts context (if this is a context variant)
   */
  private generatePluralKeysForTrans (
    key: string,
    defaultValue: string | undefined,
    ns: string | false | undefined,
    isOrdinal: boolean,
    optionsNode?: ObjectExpression,
    explicitDefaultFromSource?: boolean,
    locations?: Array<{ file: string, line?: number, column?: number }>,
    keyAcceptingContext?: string,
    defaultValueSource?: ExtractedKey['defaultValueSource']
  ): void {
    try {
      const type = isOrdinal ? 'ordinal' : 'cardinal'

      // Generate plural forms for ALL target languages to ensure we have all necessary keys
      // This matches the behavior of generatePluralKeys used for t()
      const allPluralCategories = new Set<string>()

      for (const locale of this.config.locales) {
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

      const pluralSeparator = this.config.extract.pluralSeparator ?? '_'

      // i18next supports a special _zero form (not part of CLDR plural rules).
      // When defaultValue_zero is present in tOptions, include 'zero' in the
      // categories so that key_zero is generated with the correct default value.
      if (optionsNode) {
        const zeroDefault = getObjectPropValue(optionsNode, `defaultValue${pluralSeparator}zero`)
        if (typeof zeroDefault === 'string' && !allPluralCategories.has('zero')) {
          allPluralCategories.add('zero')
        }
      }

      const pluralCategories = Array.from(allPluralCategories).sort()

      // Get plural-specific default values from tOptions if available
      let otherDefault: string | undefined
      let ordinalOtherDefault: string | undefined

      if (optionsNode) {
        otherDefault = getObjectPropValue(optionsNode, `defaultValue${pluralSeparator}other`) as string | undefined
        ordinalOtherDefault = getObjectPropValue(optionsNode, `defaultValue${pluralSeparator}ordinal${pluralSeparator}other`) as string | undefined
      }

      // Special-case single-"other" languages: generate base key (or context variant) instead of key_other
      // (cardinals only, see call-expression-handler)
      if (!isOrdinal && pluralCategories.length === 1 && pluralCategories[0] === 'other') {
        // Determine final default for the base/other form
        const specificDefault = optionsNode ? getObjectPropValue(optionsNode, `defaultValue${pluralSeparator}other`) as string | undefined : undefined
        const finalDefault = typeof specificDefault === 'string' ? specificDefault : (typeof defaultValue === 'string' ? defaultValue : key)

        // add base key (no suffix)
        this.pluginContext.addKey({
          key,
          ns,
          defaultValue: finalDefault,
          defaultValueSource: typeof specificDefault === 'string' || typeof otherDefault === 'string' ? 'explicit' : defaultValueSource,
          hasCount: true,
          isOrdinal,
          explicitDefault: Boolean(explicitDefaultFromSource || typeof specificDefault === 'string' || typeof otherDefault === 'string'),
          locations,
          keyAcceptingContext,
          contextBaseKey: keyAcceptingContext !== key ? keyAcceptingContext : undefined
        })
        return
      }

      for (const category of pluralCategories) {
        // Look for the most specific default value (e.g., defaultValue_ordinal_one)
        const specificDefaultKey = isOrdinal ? `defaultValue${pluralSeparator}ordinal${pluralSeparator}${category}` : `defaultValue${pluralSeparator}${category}`
        const specificDefault = optionsNode ? getObjectPropValue(optionsNode, specificDefaultKey) as string | undefined : undefined

        // Determine the final default value using a clear fallback chain
        let finalDefaultValue: string | undefined
        if (typeof specificDefault === 'string') {
          // 1. Use the most specific default if it exists (e.g., defaultValue_one)
          finalDefaultValue = specificDefault
        } else if (category === 'one' && typeof defaultValue === 'string') {
          // 2. SPECIAL CASE: The 'one' category falls back to the main default value (children content)
          finalDefaultValue = defaultValue
        } else if (isOrdinal && typeof ordinalOtherDefault === 'string') {
          // 3a. Other ordinal categories fall back to 'defaultValue_ordinal_other'
          finalDefaultValue = ordinalOtherDefault
        } else if (!isOrdinal && typeof otherDefault === 'string') {
          // 3b. Other cardinal categories fall back to 'defaultValue_other'
          finalDefaultValue = otherDefault
        } else if (typeof defaultValue === 'string') {
          // 4. If no '_other' is found, all categories can fall back to the main default value
          finalDefaultValue = defaultValue
        } else {
          // 5. Final fallback to the base key itself
          finalDefaultValue = key
        }

        const finalKey = isOrdinal
          ? `${key}${pluralSeparator}ordinal${pluralSeparator}${category}`
          : `${key}${pluralSeparator}${category}`

        this.pluginContext.addKey({
          key: finalKey,
          ns,
          defaultValue: finalDefaultValue,
          defaultValueSource: [specificDefault, otherDefault, ordinalOtherDefault].some(value => typeof value === 'string') ? 'explicit' : defaultValueSource,
          hasCount: true,
          isOrdinal,
          // Only treat plural/context variant as explicit when:
          // - the extractor indicated the default was explicit on the source element
          // - OR a plural-specific default was provided in tOptions (specificDefault/otherDefault)
          explicitDefault: Boolean(explicitDefaultFromSource || typeof specificDefault === 'string' || typeof otherDefault === 'string'),
          locations,
          // Pass through the base key that accepts context (if any)
          keyAcceptingContext,
          contextBaseKey: keyAcceptingContext !== key ? keyAcceptingContext : undefined
        })
      }
    } catch (e) {
      // Fallback to a simple key if Intl API fails
      this.pluginContext.addKey({
        key,
        ns,
        defaultValue,
        defaultValueSource,
        locations
      })
    }
  }

  /**
   * Extracts element name from JSX opening tag.
   *
   * Handles both simple identifiers and member expressions:
   * - `<Trans>` → 'Trans'
   * - `<React.Trans>` → 'React.Trans'
   *
   * @param node - JSX element node
   * @returns Element name or undefined if not extractable
   */
  private getElementName (node: JSXElement): string | undefined {
    if (node.opening.name.type === 'Identifier') {
      return node.opening.name.value
    } else if (node.opening.name.type === 'JSXMemberExpression') {
      let curr: any = node.opening.name
      const names: string[] = []
      while (curr.type === 'JSXMemberExpression') {
        if (curr.property.type === 'Identifier') names.unshift(curr.property.value)
        curr = curr.object
      }
      if (curr.type === 'Identifier') names.unshift(curr.value)
      return names.join('.')
    }
    return undefined
  }
}
