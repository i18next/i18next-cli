import { glob } from 'glob'
import { readFile } from 'node:fs/promises'
import { parse } from '@swc/core'
import { extname, relative } from 'node:path'
import { EventEmitter } from 'node:events'
import { styleText } from 'node:util'
import { ConsoleLogger } from './utils/logger.js'
import { createSpinnerLike } from './utils/wrap-ora.js'
import { translatableAttributes, ignoredAttributeLowerSet, ignoredTags as sharedIgnoredTags, acceptedTags as sharedAcceptedTags, importAliases, jsxElementName, resolveElementAttributes } from './utils/jsx-attributes.js'
import { normalizeSpansToCharIndices, collectIgnoredLineRanges, lineColumnFromOffset, isSimpleTemplateLiteral } from './extractor/parsers/ast-utils.js'
import { trimTextNode } from './extractor/parsers/jsx-parser.js'
import { matchesFunctionPattern } from './extractor/utils/function-matcher.js'
import { ASTVisitors } from './extractor/core/ast-visitors.js'
import { nativeExtensions, warnUnhandledFile } from './extractor/core/extractor.js'
import { getNestedValue } from './utils/nested-object.js'
import { getOutputPath, globToRegex, loadTranslationFile, toGlobPatterns } from './utils/file-utils.js'
import { parse as parseHtml, type ASTNode } from 'html-parse-stringify'
import type { JSXElementChild } from '@swc/core'
import { loadMessageAnalyzer, lintMessageFormatResources, lintI18nextResources, interpolationNames, hasFormattedInterpolation, type MessageAnalyzer } from './utils/message-format.js'
import { applyLintBaseline, lintBaselinePath, readLintBaseline, writeLintBaseline } from './utils/lint-baseline.js'
import { shouldShowFunnel, recordFunnelShown } from './utils/funnel-msg-tracker.js'
import type { I18nextToolkitConfig, Logger, LintIssue, Plugin, LintPluginContext, ExtractedKey } from './types.js'

const LOCIZE_SIGNUP_URL = 'https://www.locize.app/register?from=i18next_cli__lint'

// Known i18next t() option keys that are NOT interpolation parameters.
// These should not be flagged as "unused" in the translation string.
const i18nextOptionKeys = new Set([
  'defaultValue', 'count', 'context', 'ns', 'lng', 'lngs',
  'fallbackLng', 'returnDetails', 'returnObjects', 'joinArrays',
  'postProcess', 'interpolation', 'skipInterpolation', 'replace',
  'ordinal', 'keySeparator', 'nsSeparator', 'tDescription', 'keyPrefix',
  'formatParams',
])
function isI18nextOptionKey (key: string): boolean {
  if (i18nextOptionKeys.has(key)) return true
  // defaultValue_one, defaultValue_other, defaultValue_many, etc.
  if (key.startsWith('defaultValue_')) return true
  return false
}

// Builds the full dotted callee name (e.g. 'i18n.t', 'tProps.label') and the
// bare last segment ('t', 'label') for a CallExpression, so both exact and
// wildcard function patterns can be matched against it.
function getCalleeNames (node: any): { calleeName: string, fullCalleeName: string } {
  let calleeName = ''
  let fullCalleeName = ''
  if (node.callee) {
    if (node.callee.type === 'Identifier') {
      calleeName = node.callee.value || node.callee.name || ''
      fullCalleeName = calleeName
    } else if (node.callee.type === 'MemberExpression') {
      const parts: string[] = []
      let current: any = node.callee
      let computed = false
      while (current?.type === 'MemberExpression') {
        if (current.property?.type === 'Identifier') {
          parts.unshift(current.property.value || current.property.name)
        } else {
          computed = true
          break
        }
        current = current.object
      }
      if (!computed) {
        if (current?.type === 'ThisExpression') {
          parts.unshift('this')
        } else if (current?.type === 'Identifier') {
          parts.unshift(current.value || current.name)
        } else {
          parts.length = 0
        }
      }
      if (node.callee.property?.type === 'Identifier') {
        calleeName = node.callee.property.value || node.callee.property.name
      }
      fullCalleeName = parts.length ? parts.join('.') : calleeName
    }
  }
  return { calleeName, fullCalleeName }
}

// Returns true when a CallExpression's callee matches one of the configured
// translation functions (config.extract.functions, default ['t', '*.t']) and none of
// `lint.ignoredFunctions` (marker functions whose calls are extracted but not linted, #382).
function isTranslationCall (node: any, config: I18nextToolkitConfig): boolean {
  if (!node || node.type !== 'CallExpression') return false
  const { calleeName, fullCalleeName } = getCalleeNames(node)
  const matches = (patterns: string[]) => patterns.some(pattern =>
    matchesFunctionPattern(fullCalleeName, pattern) ||
    // Backwards-compatible: '*.X' also matches a call whose last segment is X
    // (covers computed member expressions where the full chain is unavailable).
    (pattern.startsWith('*.') && calleeName === pattern.slice(2)))
  return matches(config.extract.functions || ['t', '*.t']) && !matches(config.lint?.ignoredFunctions ?? [])
}

// The argument names of an ICU or MF2 message; none when it does not parse (`lint` reports
// syntax errors of translation files on its own).
function messageArgs (analyze: MessageAnalyzer, str: string): string[] {
  try {
    return [...analyze(str).args]
  } catch {
    return []
  }
}

// Helper to lint interpolation parameter errors in t() calls.
// The strings are the primary language's values of the keys the extractor resolves for the call (namespace,
// keyPrefix, plural and context forms included); the variables of all of them count, since i18next may render any.
// With `analyze` (extract.messageFormat 'icu' or 'mf2') the arguments come from the message parser
// instead of the {{…}} pattern, so ICU/MF2 braces are not read as i18next interpolation.
async function lintInterpolationParams (ast: any, code: string, config: I18nextToolkitConfig, primaryValue: ReturnType<typeof primaryValueLookup>, analyze?: MessageAnalyzer): Promise<LintIssue[]> {
  const issues: LintIssue[] = []
  // Only run if enabled (default true)
  const enabled = config.lint?.checkInterpolationParams !== false
  if (!enabled) return issues
  // Variables that i18next's interpolation.defaultVariables fills in count as provided in every call
  const defaultVariables = config.lint?.defaultVariables ?? []

  // Helper for line number
  const getLineNumber = (pos: number): number => {
    return code.substring(0, pos).split('\n').length
  }

  // Collect call sites first so we can advance the search position sequentially,
  // fixing where duplicate keys all resolved to the first occurrence's line.
  interface CallSite {
    node: any
    /** The default string of `t('key', 'Default {{foo}}', { foo })`, checked instead of the translation */
    defaultString?: string
    /** A string key, checked itself when it has no translation (a natural-language key) */
    key?: string
    /** The `defaultValue` / `defaultValue_one` … strings of the options, checked before the key when there is no translation */
    defaultValues: string[]
    searchText: string
    /** Start of the first argument, a file-relative character index once the spans are normalised */
    start?: number
    paramKeys: string[]
    /** Written keys i18next ignores, next to a `replace` that is not a string */
    unusedKeys: string[]
    /** paramKeys are the keys of a literal `replace` */
    fromReplace: boolean
    /** The params may hold variables that are not written out (a spread, a computed key, a `replace` variable) */
    unknownParams: boolean
  }
  const callSites: CallSite[] = []

  // The keys the extractor resolves for each call, walked once and only for a file with a call to check:
  // `useTranslation('home', { keyPrefix: 'a' })` + `t('b', { count })` → home:a.b_one, home:a.b_other
  let keysByCall: Map<any, ExtractedKey[]> | undefined
  // The values of the call's own keys, and those of the keys its `$t()` references name: a nested
  // key gets its variables from its inline options or else from the call's, so they can use a param
  // but are not required of it (`t('$t(item, {"count": {{n}} })', { n })`)
  const valuesOfCall = async (call: any): Promise<{ own: string[], nested: string[] }> => {
    keysByCall ??= extractedKeysByNode(ast, code, config)
    const own: string[] = []
    const nested: string[] = []
    for (const { key, ns, nested: isNested } of keysByCall.get(call) ?? []) {
      const value = await primaryValue(fileNamespace(ns), key)
      // '' is no translation: i18next falls back like for a missing one (returnEmptyString: false, its default since 27)
      if (typeof value === 'string' && value !== '') (isNested ? nested : own).push(value)
    }
    return { own, nested }
  }

  // Traverse AST for CallExpressions matching t() or i18n.t()
  function walk (node: any, ancestors: any[]) {
    if (!node || typeof node !== 'object') return
    const currentAncestors = [...ancestors, node]

    // Handle CallExpression nodes
    if (node.type === 'CallExpression') {
      handleCallExpression(node, currentAncestors)
    }

    // Recurse into all child nodes (arrays and objects), skip 'span'
    for (const key of Object.keys(node)) {
      if (key === 'span') continue
      const child = node[key]
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item === 'object') walk(item, currentAncestors)
        }
      } else if (child && typeof child === 'object') {
        walk(child, currentAncestors)
      }
    }
  }

  // Modularized CallExpression handler
  function handleCallExpression (node: any, ancestors: any[]) {
    if (isTranslationCall(node, config)) {
      // Support both .expression and direct node for arguments
      const arg0raw = node.arguments?.[0]
      const arg1raw = node.arguments?.[1]
      const arg2raw = node.arguments?.[2]
      const arg0 = arg0raw?.expression ?? arg0raw
      const arg1 = arg1raw?.expression ?? arg1raw
      const arg2 = arg2raw?.expression ?? arg2raw

      // Only check interpolation params if the first argument is a string literal or a selector
      const isSelector = arg0?.type === 'ArrowFunctionExpression'
      if (arg0?.type === 'StringLiteral' || isSelector) {
        const keyOrStr = arg0.value

        // Detect 3-argument form: t('key', 'Default string {{foo}}', { foo })
        // In this form arg1 is the default string and arg2 is the params object.
        const isThreeArgForm = arg1?.type === 'StringLiteral' && arg2 !== undefined
        const translationArg = isThreeArgForm ? arg1 : arg0
        const paramsArg = isThreeArgForm ? arg2 : arg1

        // If a params argument exists but is NOT an object literal (e.g. it's a variable),
        // we cannot statically determine its keys — skip the interpolation check to avoid
        // false positives.
        if (paramsArg && paramsArg.type !== 'ObjectExpression') {
          return
        }

        // The written keys of an object literal; `unknown` when a spread or a computed key can add any other
        const writtenKeys = (object: any): { keys: string[], unknown: boolean } => {
          const keys: string[] = []
          let unknown = false
          for (const p of object.properties) {
            if (p.type === 'KeyValueProperty' && p.key) {
              // Standard key:value property like { name: "value" }
              if (p.key.type === 'Identifier' || p.key.type === 'StringLiteral') keys.push(p.key.value)
              else unknown = true
            } else if (p.type === 'ShorthandProperty' || p.type === 'Identifier') {
              // Shorthand property like { hours, minutes }
              const k = p.value ?? p.name
              if (typeof k === 'string') keys.push(k)
            } else if (p.type === 'SpreadElement') {
              unknown = true
            }
          }
          return { keys, unknown }
        }

        // paramKeys are the variables i18next interpolates, unusedKeys the written keys it ignores.
        // Like a params variable (#203), a spread, a computed key or a non-literal `replace` can
        // provide any variable, so then the "not provided" check is skipped.
        let paramKeys: string[] = []
        let unusedKeys: string[] = []
        let fromReplace = false
        let unknownParams = false
        if (paramsArg?.type === 'ObjectExpression') {
          const params = writtenKeys(paramsArg)
          paramKeys = params.keys
          unknownParams = params.unknown
          const replace = paramsArg.properties.find((p: any) => p.type === 'KeyValueProperty' && (p.key?.type === 'Identifier' || p.key?.type === 'StringLiteral') && p.key.value === 'replace')
          const replaceValue = replace ? (replace.value?.expression ?? replace.value) : undefined
          // i18next interpolates the variables of `replace` instead of the options when it is not a string
          if (replaceValue && replaceValue.type !== 'StringLiteral') {
            unusedKeys = params.keys.filter(k => !isI18nextOptionKey(k))
            if (replaceValue.type === 'ObjectExpression') {
              const replaceParams = writtenKeys(replaceValue)
              paramKeys = replaceParams.keys
              fromReplace = true
              unknownParams ||= replaceParams.unknown
            } else {
              paramKeys = []
              unknownParams = true
            }
          }
        }

        // spans are file-relative character indices here (normalizeSpansToCharIndices)
        const searchText = isSelector ? code.slice(arg0.span.start, arg0.span.end) : (arg0.raw ?? `"${arg0.value}"`)
        const defaultValues: string[] = paramsArg?.type === 'ObjectExpression'
          ? paramsArg.properties
            .filter((p: any) => p.type === 'KeyValueProperty' && /^defaultValue(_|$)/.test(p.key?.value) && (p.value?.expression ?? p.value)?.type === 'StringLiteral')
            .map((p: any) => (p.value.expression ?? p.value).value)
          : []
        callSites.push({
          node,
          start: arg0.span?.start,
          defaultString: isThreeArgForm ? (translationArg as any).value : undefined,
          key: isSelector ? undefined : keyOrStr,
          defaultValues,
          searchText,
          paramKeys,
          unusedKeys,
          fromReplace,
          unknownParams
        })
      }
    }
  }

  walk(ast, [])

  // The line comes from the node's span, like for hardcoded strings (#283): a text search
  // would stop at any earlier occurrence of the key (a string, a comment, a skipped call),
  // and the ignore directives are matched by line. When a span is unavailable, fall back
  // to a search in source order, advancing lastSearchIndex so that each occurrence of the
  // same string literal finds its own line (#187).
  let lastSearchIndex = 0
  for (const { node, start, defaultString, key, defaultValues, searchText, paramKeys, unusedKeys, fromReplace, unknownParams } of callSites) {
    let issueLineNumber = typeof start === 'number' ? lineColumnFromOffset(code, start)?.line : undefined
    if (issueLineNumber === undefined) {
      const position = code.indexOf(searchText, lastSearchIndex)
      if (position === -1) continue
      lastSearchIndex = position + searchText.length
      issueLineNumber = getLineNumber(position)
    }
    const values = defaultString !== undefined ? { own: [defaultString], nested: [] } : await valuesOfCall(node)
    let strings = values.own
    // no translation: i18next renders the default value, else the key
    if (!strings.length) strings = defaultValues.length ? defaultValues : key !== undefined ? [key] : []
    const namesOf = (list: string[]) => [...new Set(list.flatMap(str => analyze ? messageArgs(analyze, str) : interpolationNames(str, config.extract)))]
    const keys = namesOf(strings)
    const usedKeys = [...keys, ...namesOf(values.nested)]
    // i18next hands every option of the call to the formatter (`{{amount, currency}}` with `{ amount, currency }`),
    // so with a formatted interpolation a key that is no variable may be a formatter option: not reported as unused.
    // ponytail: an unused key next to one goes unreported; a misspelt variable still shows as not provided.
    const formatterOptions = !analyze && [...strings, ...values.nested].some(str => hasFormattedInterpolation(str, config.extract))

    // Only check for unused parameters if there is at least one interpolation key in the string
    if (keys.length > 0) {
      // i18next supports nested object access via dot notation (e.g. {{author.name}} with { author }).
      // For each interpolation key, check if the root (part before the first dot) matches a provided param.
      const provided = [...paramKeys, ...defaultVariables]
      for (const k of keys) {
        const root = k.split('.')[0]
        if (!unknownParams && !provided.includes(k) && !provided.includes(root)) {
          issues.push({
            text: `Interpolation parameter "${k}" was not provided`,
            line: issueLineNumber,
            type: 'interpolation',
          })
        }
      }
      // For each provided param, check if it is used either directly or as the root of a dotted key.
      // Skip known i18next t() option keys that are not interpolation parameters; inside `replace`
      // every key is a variable. Keys next to a `replace` are not interpolated, so they are unused.
      for (const pk of paramKeys) {
        if (!fromReplace && isI18nextOptionKey(pk)) continue
        const isUsed = usedKeys.some(k => k === pk || k.split('.')[0] === pk)
        if (!isUsed && !formatterOptions) {
          issues.push({
            text: `Parameter "${pk}" is not used in translation string`,
            line: issueLineNumber,
            type: 'interpolation',
          })
        }
      }
      for (const pk of formatterOptions ? [] : unusedKeys) {
        issues.push({
          text: `Parameter "${pk}" is not used in translation string`,
          line: issueLineNumber,
          type: 'interpolation',
        })
      }
    }
  }

  return issues
}

// Literal text that is punctuation only (no letters/digits). Covers ASCII, the
// CJK fullwidth forms and Arabic variants, since those are exactly the marks whose
// spacing/shape differ per language (French narrow no-break space before ':',
// fullwidth '：' in CJK, RTL reordering).
const PUNCTUATION_ONLY_RE = /^[:.!?,;\-–—…·/|&()[\]{}"'«»„“”‘’：．！？，；、。〜～؛،؟]+$/

/**
 * Detects string concatenation involving translated strings — an i18n
 * anti-pattern because word order and grammar differ across languages, so
 * gluing translated fragments together produces ungrammatical output in
 * languages that reorder, inflect, or gender the pieces.
 *
 * Flags two patterns:
 *   JS  — a `+` expression where an operand is a t() call, or a template literal
 *         with one:
 *           t('greeting') + ', ' + name
 *           `${t('greeting')}, ${name}`
 *   JSX — a sentence split across ≥2 adjacent translation units (a <Trans>
 *         component or a `{t(...)}` expression) rendered as direct siblings:
 *           <p><Trans>Hello</Trans> <Trans>World</Trans></p>
 *           <p><Trans>new</Trans>{t('cat')}</p>
 *
 * The fix in both cases is a single key with placeholders:
 *   t('greeting', { name })  /  <Trans i18nKey="greeting">Hello {{name}}</Trans>
 *
 * Additionally, when `lint.checkPunctuationConcatenation` is enabled (opt-in,
 * default 'off'), flags punctuation glued onto a translation:
 *   <label><Trans>Email</Trans>:</label>   /   <div>- <Trans>item</Trans></div>
 *
 * Severity for both is controlled by their config option: 'warn' reports without
 * failing the run, 'error' makes it fail (exit non-zero), 'off'/false disables it.
 */
function lintConcatenation (ast: any, code: string, config: I18nextToolkitConfig): LintIssue[] {
  const issues: LintIssue[] = []
  // Resolve each check's severity independently. `false`/'off' disable a check;
  // `'error'` makes it fail the run (exit non-zero); `true`/'warn' warn.
  // checkConcatenation defaults to on ('warn'); checkPunctuationConcatenation
  // defaults to off (opt-in), since punctuation outside a translation is often
  // deliberate and flagging it by default would be noisy.
  const setting = config.lint?.checkConcatenation
  const concatEnabled = setting !== false && setting !== 'off'
  const severity: 'error' | 'warning' = setting === 'error' ? 'error' : 'warning'

  const punctSetting = config.lint?.checkPunctuationConcatenation
  const punctEnabled = punctSetting === true || punctSetting === 'warn' || punctSetting === 'error'
  const punctSeverity: 'error' | 'warning' = punctSetting === 'error' ? 'error' : 'warning'

  if (!concatEnabled && !punctEnabled) return issues

  const transComponents = new Set((config.extract.transComponents || ['Trans']).map(s => s.toLowerCase()))

  const lineOf = (node: any): number => {
    const start = node?.span?.start
    if (typeof start === 'number') {
      const pos = lineColumnFromOffset(code, start)
      if (pos) return pos.line
    }
    // ponytail: span normalisation failed (also degrades ignore handling); coarse line 1.
    return 1
  }

  // A JSXText span starts right after the preceding tag, so it can begin on an
  // earlier line than its visible text. Skip the leading whitespace to report the
  // line the punctuation actually sits on.
  const lineOfText = (node: any): number => {
    const start = node?.span?.start
    if (typeof start === 'number' && typeof node.value === 'string') {
      const offset = node.value.length - node.value.trimStart().length
      const pos = lineColumnFromOffset(code, start + offset)
      if (pos) return pos.line
    }
    return lineOf(node)
  }

  // Is `node` a translated-string operand of a concatenation? True when it is a
  // t() call, or a `+` chain or template literal that itself contains one.
  // Deliberately does NOT descend into other call/member expressions, so
  // `arr.indexOf(t('x')) + 1` (numeric +, t() used only as a lookup argument)
  // is not flagged.
  const isTranslatedConcatOperand = (node: any): boolean => {
    let n = node?.expression ?? node
    // Unwrap parenthesis / TS assertion wrappers.
    while (n && (n.type === 'ParenthesisExpression' || n.type === 'TsAsExpression' || n.type === 'TsNonNullExpression' || n.type === 'TsConstAssertion')) {
      n = n.expression
    }
    if (!n) return false
    if (isTranslationCall(n, config)) return true
    if (n.type === 'BinaryExpression' && n.operator === '+') {
      return isTranslatedConcatOperand(n.left) || isTranslatedConcatOperand(n.right)
    }
    return isTranslatedTemplate(n)
  }

  // A template literal that joins a t() call with text or another value:
  // `${t('greeting')}, ${name}`, but not `${t('greeting')}` alone. Markup
  // (`<b>${t('title')}</b>`) and a URL or path (`${base}/${t('slug')}`,
  // `?q=${t('term')}`) are no sentence. A template literal type (`a.${string}`)
  // has the same node type, but no expressions.
  const isTranslatedTemplate = (node: any): boolean => {
    if (node.type !== 'TemplateLiteral' || !node.expressions?.some(isTranslatedConcatOperand)) return false
    const text = node.quasis.map(templateText).join('\0').trim()
    const isMarkup = /<\/?[a-z\0]/i.test(text)
    const isAddress = isUrlOrPath(text) || /^(?:\S*(?:[/#]|[?&][^\s=]+=)|(?:mailto|tel|sms):)\S*$/.test(text)
    return !/^\0?$/.test(text) && !isMarkup && !isAddress
  }

  // Does `node` join a translated string with something else?
  const isTranslatedConcat = (node: any): boolean =>
    node?.type === 'BinaryExpression' && node.operator === '+'
      ? isTranslatedConcatOperand(node.left) || isTranslatedConcatOperand(node.right)
      : !!node && isTranslatedTemplate(node)

  const getJsxName = (el: any): string | null => {
    const nameNode = el?.opening?.name ?? el?.name
    if (!nameNode) return null
    if (nameNode.type === 'JSXIdentifier' || nameNode.type === 'Identifier') return nameNode.value ?? nameNode.name ?? null
    // e.g. Foo.Trans → use the last segment
    if (nameNode.type === 'JSXMemberExpression') return nameNode.property?.value ?? nameNode.property?.name ?? null
    return null
  }

  // `parentJoins`: the parent is (part of) a concatenation that is already reported
  const walk = (node: any, parent: any, parentJoins: boolean) => {
    if (!node || typeof node !== 'object') return

    // JS: `+` or a template literal joining a t() call with something else. Only
    // report the outermost one of a chain, so one chain = one issue. A tagged
    // template (gql`…`) gets its parts one by one and joins nothing itself.
    const isInsideChain = /^(?:Parenthesis|TsAs|TsNonNull|TsConst)/.test(node.type) ||
      (node.type === 'BinaryExpression' && node.operator === '+' && parent?.type === 'BinaryExpression' && parent.operator === '+')
    const joins = isInsideChain
      ? parentJoins
      : concatEnabled && parent?.type !== 'TaggedTemplateExpression' && isTranslatedConcat(node)
    if (joins && !parentJoins) {
      issues.push({
        text: 'Avoid string concatenation in translations. Use a single string with placeholders instead.',
        line: lineOf(node),
        type: 'concatenation',
        severity,
      })
    }

    // JSX: a sentence split across ≥2 adjacent translation units rendered as
    // direct siblings — a <Trans> component or a `{t(...)}` expression. Covers
    // <Trans>…</Trans><Trans>…</Trans>, <Trans>…</Trans>{t(…)} and {t(…)}{t(…)}.
    if ((node.type === 'JSXElement' || node.type === 'JSXFragment') && Array.isArray(node.children)) {
      const children = node.children.filter((c: any) => c && typeof c === 'object')
      const isUnit = (child: any): boolean => {
        if (child.type === 'JSXElement') {
          const name = getJsxName(child)
          return !!name && transComponents.has(name.toLowerCase())
        }
        if (child.type === 'JSXExpressionContainer') return isTranslationCall(child.expression, config)
        return false
      }

      const units = children.filter(isUnit)
      let reportedHere = false
      if (concatEnabled && units.length >= 2) {
        issues.push({
          text: 'Avoid splitting text across multiple translations (<Trans> or t()). Use a single translation with placeholders instead.',
          line: lineOf(units[0]),
          type: 'concatenation',
          severity,
        })
        reportedHere = true
      }

      // Punctuation glued onto a translation, e.g. `<Trans>Email</Trans>:` or
      // `- <Trans>item</Trans>`. Skipped when the element was already reported
      // above, so one problem yields one issue. Opt-in via config.
      if (punctEnabled && !reportedHere) {
        for (let i = 0; i < children.length; i++) {
          const child = children[i]
          if (child.type !== 'JSXText') continue
          const trimmed = child.value.trim()
          if (!trimmed || !PUNCTUATION_ONLY_RE.test(trimmed)) continue
          // Only flag when it actually abuts a translation (previous or next
          // non-blank sibling), not when it merely shares a parent.
          const prev = children.slice(0, i).reverse().find((c: any) => c.type !== 'JSXText' || c.value.trim())
          const next = children.slice(i + 1).find((c: any) => c.type !== 'JSXText' || c.value.trim())
          const neighbour = [prev, next].find(c => c && isUnit(c))
          if (!neighbour) continue
          issues.push({
            text: `Avoid concatenating punctuation ("${trimmed}") with a translation. Include it in the translation string or use semantic markup, since punctuation spacing and form differ across languages.`,
            line: lineOfText(child),
            type: 'concatenation',
            severity: punctSeverity,
          })
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'span') continue
      const child = node[key]
      if (Array.isArray(child)) {
        for (const item of child) walk(item, node, joins)
      } else if (child && typeof child === 'object') {
        walk(child, node, joins)
      }
    }
  }

  walk(ast, null, false)
  return issues
}

// The keys the extractor resolves per node (a t() call, a <Trans> element): selector path, keyPrefix,
// namespace scope, context and plural forms included
function extractedKeysByNode (ast: any, code: string, config: I18nextToolkitConfig): Map<any, ExtractedKey[]> {
  const found = new Map<any, ExtractedKey[]>()
  let current: any
  const silent: Logger = { info () {}, warn () {}, error () {} }
  const context = {
    addKey: (key: ExtractedKey) => { found.set(current, [...(found.get(current) ?? []), key]) },
    config,
    logger: silent,
    getVarFromScope: () => undefined,
    setVarInScope: () => {},
  }
  const visitors = new ASTVisitors(config, context, silent, { onBeforeVisitNode: (node: any) => { current = node } })
  visitors.setCurrentFile('', code)
  visitors.visit(ast)
  return found
}

// A child of <Trans> as react-i18next numbers it: text, an element with its own children, or anything
// else (an interpolation object, an expression that may render an element), which the check leaves alone
type TransChild =
  | { kind: 'text', text: string }
  | { kind: 'element', name?: string, children: TransChild[], dynamicList: boolean }
  | { kind: 'other' }

// The children as the extractor counts them for the default value (swcChildrenToReactNodes in jsx-parser.ts):
// whitespace with a line break and {/* comments */} are no children, a {' '} is one
function transChildren (children: JSXElementChild[]): TransChild[] {
  const result: TransChild[] = []
  for (const child of children) {
    if (child.type === 'JSXText') {
      const text = trimTextNode(child.value)
      if (text !== null) result.push({ kind: 'text', text })
    } else if (child.type === 'JSXElement' || child.type === 'JSXFragment') {
      const opening = child.type === 'JSXElement' ? child.opening : undefined
      result.push({
        kind: 'element',
        // only an HTML element (<p>) matches a kept HTML tag of the translation
        name: opening?.name.type === 'Identifier' && /^[a-z]/.test(opening.name.value) ? opening.name.value : undefined,
        children: transChildren(child.children),
        dynamicList: !!opening?.attributes.some(a => a.type === 'JSXAttribute' && a.name.type === 'Identifier' && a.name.value === 'i18nIsDynamicList'),
      })
    } else if (child.type === 'JSXExpressionContainer') {
      let expr: any = child.expression
      while (expr.type === 'TsAsExpression' || expr.type === 'ParenthesisExpression') expr = expr.expression
      if (expr.type === 'JSXEmptyExpression') continue
      if (expr.type === 'StringLiteral') result.push({ kind: 'text', text: expr.value })
      else if (expr.type === 'TemplateLiteral' && isSimpleTemplateLiteral(expr)) result.push({ kind: 'text', text: expr.quasis[0].raw })
      else result.push({ kind: 'other' })
    } else {
      result.push({ kind: 'other' })
    }
  }
  return result
}

// The HTML elements React allows no children for
const voidElements = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

/**
 * Resolves the tags of a translation against the <Trans> children like react-i18next's renderNodes and returns
 * those that do not render what they wrap: a tag with content on a text child renders that text instead, a tag
 * past the last child loses its markup, an empty tag drops the text of its element, and content on a `<br/>`
 * makes React throw.
 */
function transTagProblems (children: TransChild[], value: string, keep: string[]): string[] {
  const problems: string[] = []
  const walk = (scope: TransChild[], nodes: ASTNode[], path: string) => {
    // an expression as the only child ({items}) may be an array, which react-i18next indexes into
    if (scope.length === 1 && scope[0].kind === 'other') return
    const keptSeen: Record<string, number> = {}
    for (const node of nodes) {
      if (node.type !== 'tag') continue
      const hasContent = node.children.length > 0
      const tag = `${path}<${node.name}${hasContent ? '' : '/'}>`
      if (/^\d+$/.test(node.name)) {
        const child = scope[Number(node.name)]
        if (!child) {
          problems.push(`${tag} points past the last child (${scope.length} ${scope.length === 1 ? 'child' : 'children'}), so it renders without its markup`)
        } else if (child.kind === 'text') {
          if (hasContent) problems.push(`${tag} points to the text ${JSON.stringify(child.text)}, which replaces its content`)
        } else if (child.kind === 'element' && !child.dynamicList) {
          if (hasContent && child.name && voidElements.has(child.name)) problems.push(`${tag} points to <${child.name}/>, which cannot have content (React throws)`)
          else if (!hasContent && child.children.some(c => c.kind === 'text')) problems.push(`${tag} is empty, so the element it points to renders without its text`)
          else walk(child.children, node.children, `${tag} > `)
        }
      } else if (!node.voidElement) {
        // a kept HTML tag (<p>, the only other tag parsed) opens the children of the n-th element of that
        // name at its level (react-i18next#1919), or keeps the scope when there is none
        const n = keptSeen[node.name] = (keptSeen[node.name] ?? -1) + 1
        const matched = scope.filter(c => c.kind === 'element' && c.name === node.name)[n]
        walk(matched?.kind === 'element' ? matched.children : scope, node.children, `${tag} > `)
      }
    }
  }
  // parsed like react-i18next does: wrapped in <0>, only numbered and kept HTML tags are markup
  const [root] = parseHtml(`<0>${value}</0>`, { allowedTags: (name: string) => /^\d+$/.test(name) || keep.includes(name) })
  if (root?.type === 'tag') walk(children, root.children, '')
  return problems
}

// The namespace of the file an extracted key lives in: `defaultNS: false` writes the keys without one
const fileNamespace = (ns: string | false | undefined): string | undefined => ns === false ? undefined : ns || 'translation'

// The primary language's value of a key, from the file `extract` writes it to: one per namespace, or a merged one
function primaryValueLookup (config: I18nextToolkitConfig): (namespace: string | undefined, key: string) => Promise<unknown> {
  const { output, mergeNamespaces } = config.extract
  const primary = config.extract.primaryLanguage || config.locales[0] || 'en'
  const keySeparator = config.extract.keySeparator ?? '.'
  const merged = mergeNamespaces || (typeof output === 'string' && !output.includes('{{namespace}}'))
  const files = new Map<string, Promise<Record<string, any> | null>>()
  return async (namespace, key) => {
    const file = getOutputPath(output, primary, merged ? undefined : namespace)
    // a file that does not parse makes `extract`, `sync` and `status` fail loudly, so `lint` skips it
    if (!files.has(file)) files.set(file, loadTranslationFile(file).catch(() => null))
    let resources = await files.get(file)
    // a merged file holds one object per namespace, unless it is flat (one file per language, nested keys and all)
    const nsResources = merged && namespace && config.extract.defaultNS !== false && config.extract.nsSeparator !== false ? resources?.[namespace] : undefined
    if (typeof nsResources === 'object' && nsResources !== null && !Array.isArray(nsResources)) resources = nsResources
    return resources ? getNestedValue(resources, key, keySeparator) : undefined
  }
}

/**
 * `lint.checkTransIndices`: the tags of the primary language's translations of every <Trans> with children,
 * context and plural forms included, against those children. A <Trans> with `components` is skipped.
 * ponytail: keys resolve per file like those of the interpolation check, without extract's cross-file pre-scan, so a
 * namespace or keyPrefix from an imported constant reads the defaultNS file; one findKeys pass per run if that matters.
 */
async function lintTransIndices (ast: any, code: string, config: I18nextToolkitConfig, primaryValue: ReturnType<typeof primaryValueLookup>, severity: 'error' | 'warning'): Promise<LintIssue[]> {
  const transComponents = config.extract.transComponents || ['Trans']
  // ponytail: a file using react-i18next/icu.macro is skipped as a whole, its <Trans> compiles to `components`
  if (!transComponents.some(name => code.includes(`<${name}`)) || code.includes('icu.macro')) return []
  const keep = config.extract.transKeepBasicHtmlNodesFor ?? ['br', 'strong', 'i', 'p']
  const aliases = importAliases(ast)
  const issues: LintIssue[] = []
  for (const [node, keys] of extractedKeysByNode(ast, code, config)) {
    if (node?.type !== 'JSXElement' || !transComponents.includes(jsxElementName(node.opening.name, aliases) ?? '')) continue
    if (node.opening.attributes.some((a: any) => a.type === 'JSXAttribute' && a.name?.value === 'components')) continue
    const children = transChildren(node.children)
    if (!children.length) continue
    const line = lineColumnFromOffset(code, node.span.start)?.line ?? 0
    const checked = new Set<string>()
    for (const { key, ns } of keys) {
      const namespace = fileNamespace(ns)
      const label = namespace ? `${namespace}:${key}` : key
      if (checked.has(label)) continue
      checked.add(label)
      const value = await primaryValue(namespace, key)
      if (typeof value !== 'string') continue
      for (const problem of transTagProblems(children, value, keep)) {
        issues.push({ text: `${label}: ${problem}`, line, type: 'transIndex', severity })
      }
    }
  }
  return issues
}

type LinterEventMap = {
  progress: [{
    message: string;
  }];
  done: [{
    success: boolean;
    message: string;
    files: Record<string, LintIssue[]>;
    /** Issues left out because the baseline file holds them */
    existingIssues: number;
    /** Baseline entries that no longer occur */
    staleBaselineEntries: number;
  }];
  error: [error: Error];
}

/**
 * Splits attribute names from the config: a plain name is matched exactly and case-insensitively, a name
 * with a `*` is a glob pattern (`'*Label'`) matched against the attribute name as written.
 */
function splitAttributeNames (list: string[]): { names: string[], patterns: RegExp[] } {
  return {
    names: list.filter(name => !name.includes('*')).map(name => name.toLowerCase()),
    patterns: list.filter(name => name.includes('*')).map(globToRegex)
  }
}

export const recommendedAcceptedTags: string[] = sharedAcceptedTags.map(s => s.toLowerCase())
export const recommendedAcceptedAttributes: string[] = translatableAttributes.map(s => s.toLowerCase())

const defaultIgnoredAttributes = ignoredAttributeLowerSet
const defaultIgnoredTags = sharedIgnoredTags

export class Linter extends EventEmitter<LinterEventMap> {
  private config: I18nextToolkitConfig
  private logger: Logger

  constructor (config: I18nextToolkitConfig, logger: Logger = new ConsoleLogger()) {
    super({ captureRejections: true })
    this.config = config
    this.logger = logger
  }

  wrapError (error: unknown) {
    const prefix = 'Linter failed to run: '
    if (error instanceof Error) {
      if (error.message.startsWith(prefix)) {
        return error
      }
      const wrappedError = new Error(`${prefix}${error.message}`)
      wrappedError.stack = error.stack
      return wrappedError
    }
    return new Error(`${prefix}${String(error)}`)
  }

  /** @param options.ignoreBaseline - report every issue, also those the baseline file holds (`lint --update-baseline`) */
  async run (options: { ignoreBaseline?: boolean } = {}) {
    const { config } = this
    try {
      this.emit('progress', { message: 'Finding source files to analyze...' })
      const defaultIgnore = ['node_modules/**']
      const extractIgnore = Array.isArray(config.extract.ignore)
        ? config.extract.ignore
        : config.extract.ignore ? [config.extract.ignore] : []
      const lintIgnore = Array.isArray(config.lint?.ignore)
        ? config.lint.ignore
        : config.lint?.ignore ? [config.lint.ignore] : []

      const sourceFiles = await glob(toGlobPatterns(config.extract.input), {
        ignore: [...defaultIgnore, ...extractIgnore, ...lintIgnore],
        // A directory named e.g. `abc.tsx` matches the input globs; reading it throws EISDIR
        nodir: true
      })
      this.emit('progress', { message: `Analyzing ${sourceFiles.length} source files...` })
      // The primary language's translations, read once per file, so the interpolation and <Trans> checks
      // look at the translated string of a key, not at the key
      const primaryValue = primaryValueLookup(config)
      const { messageFormat } = config.extract
      const analyze = messageFormat === 'icu' || messageFormat === 'mf2' ? await loadMessageAnalyzer(messageFormat) : undefined
      const transSetting = config.lint?.checkTransIndices
      const checkTransIndices = transSetting !== false && transSetting !== 'off'
      const plugins = config.plugins || []
      const lintPluginContext = this.createLintPluginContext(config)
      await this.initializeLintPlugins(plugins, lintPluginContext)
      let totalIssues = 0
      const issuesByFile = new Map<string, LintIssue[]>()

      for (const file of sourceFiles) {
        const sourceCode = await readFile(file, 'utf-8')
        const lintPrepared = await this.runLintOnLoadPipeline(sourceCode, file, plugins)
        if (lintPrepared === null) {
          this.emit('progress', { message: `Skipped ${file} by plugin` })
          continue
        }
        const code = lintPrepared

        // A non-native file (.astro, .vue, .svelte) that no lintOnLoad plugin turned into code is skipped,
        // as extract skips it; what a plugin made of it is parsed as TSX, as extract parses it
        const fileExt = extname(file).toLowerCase()
        const isNativeExt = nativeExtensions.includes(fileExt)
        if (!isNativeExt && code === sourceCode) {
          warnUnhandledFile(file, fileExt, config.extract.input, this.logger)
          continue
        }

        // Determine parser options from file extension so .ts is not parsed as TSX
        const effectiveExt = isNativeExt ? fileExt : '.tsx'
        const isTypeScriptFile = effectiveExt === '.ts' || effectiveExt === '.tsx' || effectiveExt === '.mts' || effectiveExt === '.cts'
        const isTSX = effectiveExt === '.tsx'
        const isJSX = effectiveExt === '.jsx'

        let ast: any
        try {
          ast = await parse(code, {
            syntax: isTypeScriptFile ? 'typescript' : 'ecmascript',
            tsx: isTSX,
            jsx: isJSX,
            decorators: true
          })
        } catch (err) {
          // Fallback for .ts files with JSX
          if (fileExt === '.ts' && !isTSX) {
            try {
              ast = await parse(code, {
                syntax: 'typescript',
                tsx: true,
                decorators: true
              })
              this.emit('progress', { message: `Parsed ${file} using TSX fallback` })
            } catch (err2) {
              const wrapped = this.wrapError(err2)
              this.emit('error', wrapped)
              continue
            }
          // Fallback for .js and .mjs files with JSX
          } else if ((fileExt === '.js' || fileExt === '.mjs') && !isJSX) {
            try {
              ast = await parse(code, {
                syntax: 'ecmascript',
                jsx: true,
                decorators: true
              })
              this.emit('progress', { message: `Parsed ${file} using JSX fallback` })
            } catch (err2) {
              const wrapped = this.wrapError(err2)
              this.emit('error', wrapped)
              continue
            }
          // Plugin output that is TypeScript but not TSX, e.g. a generic arrow function `<T>(x: T) => x`
          } else if (!isNativeExt) {
            try {
              ast = await parse(code, {
                syntax: 'typescript',
                decorators: true
              })
            } catch (err2) {
              const wrapped = this.wrapError(err2)
              this.emit('error', wrapped)
              continue
            }
          } else {
            const wrapped = this.wrapError(err)
            this.emit('error', wrapped)
            continue
          }
        }

        // Normalise AST spans to file-relative character indices so the ignore
        // directive can resolve the line range of the JSX element it precedes,
        // lintTransIndices reports the line of a <Trans>, and findHardcodedStrings
        // and lintInterpolationParams report the line of each node (both fall
        // back to a text search when a span is unavailable).
        try {
          normalizeSpansToCharIndices(ast, code)
        } catch {
          // If span normalisation fails for any reason, fall back to text-based
          // issue detection without block-scoped ignore support.
        }

        // Collect hardcoded string issues
        const hardcodedStrings = findHardcodedStrings(ast, code, config)
        // Collect interpolation parameter issues
        const interpolationIssues = await lintInterpolationParams(ast, code, config, primaryValue, analyze)
        // Collect string-concatenation issues
        const concatenationIssues = lintConcatenation(ast, code, config)
        // Collect <Trans> tags of the primary translation that miss their children
        const transIndexIssues = checkTransIndices ? await lintTransIndices(ast, code, config, primaryValue, transSetting === 'error' ? 'error' : 'warning') : []
        let allIssues: LintIssue[] = [...hardcodedStrings, ...interpolationIssues, ...concatenationIssues, ...transIndexIssues]

        // Filter issues suppressed by ignore-directive comments.
        //   i18next-instrument-ignore-next-line → suppresses the single next line
        //   i18next-instrument-ignore           → suppresses the whole next JSX element
        const ignoredLines = collectIgnoredLineRanges(ast, code)
        if (ignoredLines.size > 0) {
          allIssues = allIssues.filter(issue => !ignoredLines.has(issue.line))
        }

        allIssues = await this.runLintOnResultPipeline(file, allIssues, plugins)
        if (allIssues.length > 0) {
          totalIssues += allIssues.length
          issuesByFile.set(file, allIssues)
        }
      }

      const placeholderSetting = config.lint?.checkTranslationPlaceholders
      let resourceIssues = new Map<string, LintIssue[]>()
      if (analyze) {
        this.emit('progress', { message: `Checking ${messageFormat === 'mf2' ? 'MF2' : 'ICU'} messages in translation files...` })
        resourceIssues = await lintMessageFormatResources(config, analyze)
      } else if (placeholderSetting !== false && placeholderSetting !== 'off' && config.locales.length > 1) {
        this.emit('progress', { message: 'Checking placeholders in translation files...' })
        resourceIssues = await lintI18nextResources(config, placeholderSetting === 'error' ? 'error' : 'warning')
      }
      for (const [file, issues] of resourceIssues) {
        totalIssues += issues.length
        issuesByFile.set(file, [...(issuesByFile.get(file) ?? []), ...issues])
      }

      let files = Object.fromEntries(issuesByFile.entries())
      // Issues the baseline file holds (`lint --update-baseline`) are counted, not reported
      let existingIssues = 0
      let staleBaselineEntries = 0
      const baseline = options.ignoreBaseline ? undefined : await readLintBaseline(lintBaselinePath(config))
      if (baseline) {
        ({ files, existing: existingIssues, stale: staleBaselineEntries } = applyLintBaseline(files, baseline))
        totalIssues -= existingIssues
      }
      // `success` reflects errors only — warning-severity issues (e.g. string
      // concatenation) are reported but do not fail the run / CI.
      const errorCount = Object.values(files).flat().filter(i => i.severity !== 'warning').length
      const message = totalIssues > 0
        ? `Linter found ${totalIssues} potential issues${existingIssues ? ` (${existingIssues} more in the baseline)` : ''}.`
        : existingIssues ? `No new issues found (${existingIssues} in the baseline).` : 'No issues found.'
      const data = { success: errorCount === 0, message, files, existingIssues, staleBaselineEntries }
      this.emit('done', data)
      return data
    } catch (error) {
      const wrappedError = this.wrapError(error)
      this.emit('error', wrappedError)
      throw wrappedError
    }
  }

  private createLintPluginContext (config: I18nextToolkitConfig): LintPluginContext {
    return {
      config,
      logger: this.logger,
    }
  }

  private async initializeLintPlugins (plugins: Plugin[], context: LintPluginContext): Promise<void> {
    for (const plugin of plugins) {
      try {
        await plugin.lintSetup?.(context)
      } catch (err) {
        const wrapped = this.wrapError(err)
        this.emit('error', wrapped)
      }
    }
  }

  private normalizeExtension (ext: string): string {
    const trimmed = ext.trim().toLowerCase()
    if (!trimmed) return ''
    return trimmed.startsWith('.') ? trimmed : `.${trimmed}`
  }

  private shouldRunLintPluginForFile (plugin: Plugin, filePath: string): boolean {
    const hints = plugin.lintExtensions
    if (!hints || hints.length === 0) return true
    const fileExt = this.normalizeExtension(extname(filePath))
    if (!fileExt) return false
    const normalizedHints = hints.map(hint => this.normalizeExtension(hint)).filter(Boolean)
    if (normalizedHints.length === 0) return true
    return normalizedHints.includes(fileExt)
  }

  private async runLintOnLoadPipeline (initialCode: string, filePath: string, plugins: Plugin[]): Promise<string | null> {
    let code = initialCode
    for (const plugin of plugins) {
      if (!this.shouldRunLintPluginForFile(plugin, filePath)) continue
      try {
        const result = await plugin.lintOnLoad?.(code, filePath)
        if (result === null) return null
        if (typeof result === 'string') code = result
      } catch (err) {
        const wrapped = this.wrapError(err)
        this.emit('error', wrapped)
      }
    }
    return code
  }

  private async runLintOnResultPipeline (filePath: string, initialIssues: LintIssue[], plugins: Plugin[]): Promise<LintIssue[]> {
    let issues = initialIssues
    for (const plugin of plugins) {
      if (!this.shouldRunLintPluginForFile(plugin, filePath)) continue
      try {
        const result = await plugin.lintOnResult?.(filePath, issues)
        if (Array.isArray(result)) {
          issues = result
        }
      } catch (err) {
        const wrapped = this.wrapError(err)
        this.emit('error', wrapped)
      }
    }
    return issues
  }
}

/**
 * Runs the i18next linter to detect hardcoded strings and other potential issues.
 *
 * This function performs static analysis on source files to identify:
 * - Hardcoded text strings in JSX elements
 * - Hardcoded strings in JSX attributes (like alt text, titles, etc.)
 * - Text that should be extracted for translation
 *
 * The linter respects configuration settings:
 * - Uses the same input patterns as the extractor
 * - Ignores content inside configured Trans components
 * - Skips technical content like script/style tags
 * - Identifies numeric values and interpolation syntax to avoid false positives
 *
 * @param config - The toolkit configuration with input patterns and component names
 *
 * @example
 * ```typescript
 * const config = {
 *   extract: {
 *     input: ['src/**\/*.{ts,tsx}'],
 *     transComponents: ['Trans']
 *   }
 * }
 *
 * await runLinter(config)
 * // Outputs issues found or success message
 * ```
 */
export async function runLinter (config: I18nextToolkitConfig) {
  return new Linter(config).run()
}

export async function runLinterCli (
  config: I18nextToolkitConfig,
  options: { quiet?: boolean, logger?: Logger, updateBaseline?: boolean } = {}
) {
  const internalLogger = options.logger ?? new ConsoleLogger()
  const log = (msg: string) => typeof internalLogger.info === 'function' ? internalLogger.info(msg) : console.log(msg)
  const linter = new Linter(config, internalLogger)
  const spinner = createSpinnerLike('', { quiet: !!options.quiet, logger: options.logger })
  linter.on('progress', (event) => {
    spinner.text = event.message
  })
  try {
    if (options.updateBaseline) {
      const { files } = await linter.run({ ignoreBaseline: true })
      const path = lintBaselinePath(config)
      const count = await writeLintBaseline(path, files)
      spinner.succeed(styleText(['green', 'bold'], `Wrote ${count} existing issue${count === 1 ? '' : 's'} to ${relative(process.cwd(), path)}. Commit it: lint now fails only on new issues.`))
      return
    }

    const { message, files, staleBaselineEntries } = await linter.run()
    const fileEntries = Object.entries(files)
    const allIssues = fileEntries.flatMap(([, issues]) => issues)
    const hasErrors = allIssues.some(i => i.severity !== 'warning')
    const hasWarnings = allIssues.some(i => i.severity === 'warning')

    // Detailed report — colour each line by severity (red Error / yellow Warning).
    for (const [file, issues] of fileEntries) {
      if (internalLogger.info) internalLogger.info(styleText('yellow', `\n${file}`))
      else console.log(styleText('yellow', `\n${file}`))
      issues.forEach(({ text, line, type, severity }) => {
        const label = type === 'interpolation'
          ? 'Interpolation issue'
          : type === 'concatenation'
            ? 'String concatenation'
            : type === 'messageFormat'
              ? `${config.extract.messageFormat === 'mf2' ? 'MF2' : 'ICU'} message`
              : type === 'placeholder'
                ? 'Placeholder mismatch'
                : type === 'transIndex'
                  ? '<Trans> tag'
                  : 'Found hardcoded string'
        const tag = severity === 'warning' ? styleText('yellow', 'Warning:') : styleText('red', 'Error:')
        // line 0: a translation file whose format has no line lookup (YAML, JS)
        const detail = `  ${line ? `${styleText('gray', `${line}:`)} ` : ''}${tag} ${label}: "${text}"`
        if (typeof internalLogger.info === 'function') internalLogger.info(detail)
        else console.log(detail)
      })
    }

    // Summary line after the report, so a long report does not scroll it out of view:
    // fail on errors, warn when only warnings, succeed when clean.
    if (fileEntries.length && !options.quiet) log('')
    if (hasErrors) spinner.fail(styleText(['red', 'bold'], message))
    else if (hasWarnings) spinner.warn(styleText(['yellow', 'bold'], message))
    else spinner.succeed(styleText(['green', 'bold'], message))

    if (staleBaselineEntries > 0) {
      log(styleText('gray', `\n${staleBaselineEntries} baseline entr${staleBaselineEntries === 1 ? 'y no longer occurs' : 'ies no longer occur'}. Run "npx i18next-cli lint --update-baseline" to drop ${staleBaselineEntries === 1 ? 'it' : 'them'}.`))
    }

    // A placeholder broken in a translation file was edited outside the code, usually by a
    // translator or a tool: Locize runs the same check in its editor while they type.
    // Gated like the other funnel messages (never in CI/non-TTY, 24h cooldown).
    if (allIssues.some(i => i.type === 'placeholder') && await shouldShowFunnel('lint-placeholders')) {
      log(`\n💡 Locize, built by the i18next maintainers, runs this placeholder check while translators type and can fix a mismatch with AI (sign up: ${LOCIZE_SIGNUP_URL})`)
      await recordFunnelShown('lint-placeholders')
    }

    // Only errors fail the process; warning-only runs exit 0.
    if (hasErrors) process.exit(1)
  } catch (error) {
    const wrappedError = linter.wrapError(error)
    spinner.fail(wrappedError.message)
    if (internalLogger.error) internalLogger.error(wrappedError)
    else console.error(wrappedError)
    process.exit(1)
  }
}

const isUrlOrPath = (text: string) => /^(https|http|\/\/|^\/)/.test(text)

/** The text of a static part of a template literal, its escapes resolved. */
const templateText = (quasi: any): string => quasi.cooked ?? quasi.raw

/**
 * Analyzes an AST to find potentially hardcoded strings that should be translated.
 *
 * This function traverses the syntax tree looking for:
 * 1. JSX text nodes with translatable content
 * 2. String and template literals in JSX attributes that might need translation
 *
 * It applies several filters to reduce false positives:
 * - Ignores content inside Trans components (already handled)
 * - Skips script and style tag content (technical, not user-facing)
 * - Filters out numeric values (usually not translatable)
 * - Ignores interpolation syntax starting with `{{`
 * - Filters out ellipsis/spread operator notation `...`
 * - Only reports non-empty, trimmed strings
 *
 * Also checks for interpolation parameter errors in translation function calls if enabled via config.
 *
 * @param config - The toolkit configuration with input patterns and component names
 *
 * @example
 * ```typescript
 * const config = {
 *   extract: {
 *     input: ['src/**\/*.{ts,tsx}'],
 *     transComponents: ['Trans']
 *   }
 * }
 *
 * await runLinter(config)
 * // Outputs issues found or success message
 * ```
 */
function findHardcodedStrings (ast: any, code: string, config: I18nextToolkitConfig): LintIssue[] {
  const issues: LintIssue[] = []
  // A list of AST nodes that have been identified as potential issues.
  const nodesToLint: any[] = []

  const getLineNumber = (pos: number): number => {
    return code.substring(0, pos).split('\n').length
  }

  const transComponents = (config.extract.transComponents || ['Trans']).map((s: string) => s.toLowerCase())
  const customIgnoredTags = (config?.lint?.ignoredTags || config.extract.ignoredTags || []).map((s: string) => s.toLowerCase())
  const allIgnoredTags = new Set([...transComponents, ...defaultIgnoredTags.map((s: string) => s.toLowerCase()), ...customIgnoredTags])
  const { names: customIgnoredAttributes, patterns: ignoredAttributePatterns } = splitAttributeNames(config?.lint?.ignoredAttributes || config.extract.ignoredAttributes || [])
  const ignoredAttributes = new Set([...defaultIgnoredAttributes, ...customIgnoredAttributes])
  const lintAcceptedTags = config?.lint?.acceptedTags ? config.lint.acceptedTags : null
  const extractAcceptedTags = config?.extract?.acceptedTags ? config.extract.acceptedTags : null
  const rawAcceptedTags = lintAcceptedTags ?? extractAcceptedTags ?? recommendedAcceptedTags
  // 'all' disables tag filtering entirely: lint text and attributes in every tag (ignoredTags still win)
  const acceptAllTags = rawAcceptedTags === 'all'
  const acceptedTagsList = acceptAllTags ? null : (rawAcceptedTags?.map((s: string) => s.toLowerCase()) ?? null)
  const lintAcceptedAttrs = config?.lint?.acceptedAttributes ? config.lint.acceptedAttributes : null
  const extractAcceptedAttrs = config?.extract?.acceptedAttributes ? config.extract.acceptedAttributes : null
  const rawAcceptedAttrs = lintAcceptedAttrs ?? extractAcceptedAttrs ?? recommendedAcceptedAttributes
  // The object form sets the accepted attributes per JSX element (resolveElementAttributes)
  const attributeRules = Array.isArray(rawAcceptedAttrs) ? null : rawAcceptedAttrs
  const aliases = attributeRules ? importAliases(ast) : new Map<string, string>()
  const acceptedAttributeNames = Array.isArray(rawAcceptedAttrs) ? splitAttributeNames(rawAcceptedAttrs) : null
  const acceptedAttributePatterns = acceptedAttributeNames?.patterns ?? []
  const acceptedTagsSet = acceptedTagsList && acceptedTagsList.length > 0 ? new Set(acceptedTagsList) : null
  const acceptedAttributesSet = acceptedAttributeNames && Array.isArray(rawAcceptedAttrs) && rawAcceptedAttrs.length > 0 ? new Set(acceptedAttributeNames.names) : null
  // Attribute-only mode: accepted attributes are set, accepted tags are not (acceptedTags: 'all' is not attribute-only)
  const attributesOnly = (acceptedAttributesSet || attributeRules) && !acceptedTagsSet && !acceptAllTags

  // Helper: robustly extract a JSX element name from different node shapes
  const extractJSXName = (node: any): string | null => {
    if (!node) return null
    // node might be JSXOpeningElement / JSXSelfClosingElement (has .name)
    const nameNode = node.name ?? node.opening?.name ?? node.opening?.name
    if (!nameNode) {
      // maybe this node is a full JSXElement with opening.name
      if (node.opening?.name) return extractJSXName({ name: node.opening.name })
      return null
    }

    const fromIdentifier = (n: any): string | null => {
      if (!n) return null
      if (n.type === 'JSXIdentifier' && (n.name || n.value)) return (n.name ?? n.value)
      if (n.type === 'Identifier' && (n.name || n.value)) return (n.name ?? n.value)
      if (n.type === 'JSXMemberExpression') {
        const object = fromIdentifier(n.object)
        const property = fromIdentifier(n.property)
        return object && property ? `${object}.${property}` : (property ?? object)
      }
      // fallback attempts
      return n.name ?? n.value ?? n.property?.name ?? n.property?.value ?? null
    }

    const rawName = fromIdentifier(nameNode)
    return rawName ? String(rawName) : null
  }

  // Helper: extract attribute name from a JSXAttribute.name node
  const extractAttrName = (nameNode: any): string | null => {
    if (!nameNode) return null

    // Direct string (unlikely, but be defensive)
    if (typeof nameNode === 'string') return nameNode

    // Common SWC shapes:
    // JSXIdentifier: { type: 'JSXIdentifier', value: 'alt' } or { name: 'alt' }
    if (nameNode.type === 'JSXIdentifier' || nameNode.type === 'Identifier') {
      const n = (nameNode.name ?? nameNode.value ?? nameNode.raw ?? null)
      return n ? String(n) : null
    }

    // JSXNamespacedName: { type: 'JSXNamespacedName', namespace: {...}, name: {...} }
    if (nameNode.type === 'JSXNamespacedName') {
      // prefer the local name (after the colon)
      return extractAttrName(nameNode.name) ?? extractAttrName(nameNode.namespace)
    }

    // Member-like expressions (defensive)
    if (nameNode.type === 'JSXMemberExpression') {
      const left = extractAttrName(nameNode.object)
      const right = extractAttrName(nameNode.property)
      if (left && right) return `${left}.${right}`
      return right ?? left
    }

    // Some AST variants put the identifier under `.name` or `.value`
    if (nameNode.name || nameNode.value || nameNode.property) {
      return (nameNode.name ?? nameNode.value ?? nameNode.property?.name ?? nameNode.property?.value ?? null)
    }

    // Last-resort: try to stringify and extract an identifier-looking token
    try {
      const s = JSON.stringify(nameNode)
      const m = /"?(?:name|value)"?\s*:\s*"?([a-zA-Z0-9_\-:.$]+)"?/.exec(s)
      return m ? m[1] : null
    } catch {
      return null
    }
  }

  // Helper: return true if any JSX ancestor is in the ignored tags set
  const isWithinIgnoredElement = (ancestors: any[]): boolean => {
    // First: if ANY ancestor is in the ignored set -> ignore (ignored always wins)
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const an = ancestors[i]
      if (!an || typeof an !== 'object') continue
      if (an.type === 'JSXElement' || an.type === 'JSXOpeningElement' || an.type === 'JSXSelfClosingElement') {
        const name = extractJSXName(an)
        if (!name) continue
        if (allIgnoredTags.has(String(name).toLowerCase())) return true
      }
    }

    // If acceptedTags is set: use nearest enclosing JSX element to decide acceptance
    if (acceptedTagsSet) {
      for (let i = ancestors.length - 1; i >= 0; i--) {
        const an = ancestors[i]
        if (!an || typeof an !== 'object') continue
        if (an.type === 'JSXElement' || an.type === 'JSXOpeningElement' || an.type === 'JSXSelfClosingElement') {
          const name = extractJSXName(an)
          if (!name) continue
          return !acceptedTagsSet.has(String(name).toLowerCase())
        }
      }
      // no enclosing element found -> treat as ignored
      return true
    }

    // Default: not inside an ignored element
    return false
  }

  // JSX text worth reporting: no single character, ellipsis, URL, number or interpolation
  const isLintableText = (value: string): boolean => {
    const text = value.trim()
    return text.length > 1 && text !== '...' && !isUrlOrPath(text) && isNaN(Number(text)) && !text.startsWith('{{')
  }

  // The static parts of a template literal with expressions, as the JSX text they would be without it:
  // `Chart of ${n} items` like `Chart of {n} items`. None for a URL, whose later parts no longer look like one.
  const templateParts = (node: any): any[] => isUrlOrPath(templateText(node.quasis[0]).trim())
    ? []
    : node.quasis.map((q: any) => ({ ...q, value: templateText(q) })).filter((part: any) => isLintableText(part.value))

  // --- PHASE 1: Collect all potentially problematic nodes ---
  const walk = (node: any, ancestors: any[]) => {
    if (!node || typeof node !== 'object') return

    const currentAncestors = [...ancestors, node]

    if (node.type === 'JSXText') {
      // If acceptedAttributesSet exists but acceptedTagsSet does not, we're in attribute-only mode:
      // do not collect JSXText nodes when attribute-only mode is active.
      // (acceptedTags: 'all' is not attribute-only mode — it lints text in every tag.)
      if (attributesOnly) {
        // attribute-only mode: skip JSXText
      } else {
        const isIgnored = isWithinIgnoredElement(currentAncestors)
        if (!isIgnored && isLintableText(node.value)) nodesToLint.push(node)
      }
    }

    if (node.type === 'StringLiteral' || node.type === 'TemplateLiteral') {
      const hasExpressions = node.type === 'TemplateLiteral' && node.quasis.length > 1
      // `text` without expressions is a string like "text"
      const literal = node.type === 'TemplateLiteral' ? { ...node.quasis[0], value: templateText(node.quasis[0]) } : node
      const parent = currentAncestors[currentAncestors.length - 2]
      const grandparent = currentAncestors[currentAncestors.length - 3]
      // Determine whether this attribute is inside any ignored element (handles nested Trans etc.)
      const insideIgnored = isWithinIgnoredElement(currentAncestors)

      // A literal can be an attribute value in two forms:
      //   <tag attr="value" />       → parent is JSXAttribute
      //   <tag attr={"value"} />     → parent is JSXExpressionContainer, grandparent is JSXAttribute
      const attrNode = parent?.type === 'JSXAttribute'
        ? parent
        : (parent?.type === 'JSXExpressionContainer' && grandparent?.type === 'JSXAttribute' ? grandparent : null)

      if (attrNode && !insideIgnored) {
        const rawAttrName = extractAttrName(attrNode.name)
        const attrNameLower = rawAttrName ? String(rawAttrName).toLowerCase() : null
        // Check tag-level acceptance if acceptedTagsSet provided: attributes should only be considered
        // when the nearest enclosing element is accepted. Use the ancestors above the attrNode.
        const attrNodeIdx = currentAncestors.indexOf(attrNode)
        const parentElement = currentAncestors.slice(0, attrNodeIdx).reverse().find(a => a && typeof a === 'object' && (a.type === 'JSXElement' || a.type === 'JSXOpeningElement' || a.type === 'JSXSelfClosingElement'))
        if (acceptedTagsSet && parentElement) {
          const parentName = extractJSXName(parentElement)
          if (!parentName || !acceptedTagsSet.has(String(parentName).toLowerCase())) {
            // attribute is inside a non-accepted tag -> skip
            return
          }
        } else if (acceptedTagsSet && !parentElement) {
          // no enclosing element -> skip
          return
        }

        // If accepted attributes are set (per element or globally), only lint attributes explicitly accepted.
        const shouldLintAttribute = attributeRules
          ? (attrNameLower != null && resolveElementAttributes(attributeRules, jsxElementName(parentElement?.name, aliases)).accepted.has(attrNameLower))
          : acceptedAttributesSet
            ? (attrNameLower != null && (acceptedAttributesSet.has(attrNameLower) || acceptedAttributePatterns.some(re => re.test(String(rawAttrName)))))
            : (attrNameLower != null ? !ignoredAttributes.has(attrNameLower) && !ignoredAttributePatterns.some(re => re.test(String(rawAttrName))) : false)
        if (shouldLintAttribute && hasExpressions) {
          nodesToLint.push(...templateParts(node))
        } else if (shouldLintAttribute) {
          const text = literal.value.trim()
          // Filter out: empty strings, URLs, numbers, and ellipsis
          if (text && text !== '...' && !isUrlOrPath(text) && isNaN(Number(text))) {
            nodesToLint.push(literal) // Collect the node
          }
        }
      }

      // Hardcoded string inside a JSX expression container used as element child:
      //   <tag>{"hello"}</tag>   → parent is JSXExpressionContainer, grandparent is JSXElement/JSXFragment
      // Apply the same filters used for JSXText so this behaves like raw text.
      const isJsxChildExpression = parent?.type === 'JSXExpressionContainer' &&
        (grandparent?.type === 'JSXElement' || grandparent?.type === 'JSXFragment')
      if (isJsxChildExpression && !insideIgnored) {
        // Respect attribute-only mode: when acceptedAttributes is set without acceptedTags,
        // only attribute strings are linted — skip JSX child text.
        if (!attributesOnly) {
          if (hasExpressions) nodesToLint.push(...templateParts(node))
          else if (isLintableText(literal.value)) nodesToLint.push(literal)
        }
      }
    }

    // Recurse into children
    for (const key of Object.keys(node)) {
      if (key === 'span') continue
      const child = node[key]
      if (Array.isArray(child)) {
        child.forEach(item => walk(item, currentAncestors))
      } else if (child && typeof child === 'object') {
        walk(child, currentAncestors)
      }
    }
  }

  walk(ast, []) // Run the walk to collect nodes

  // --- PHASE 2: Resolve line numbers from the (already normalised) node spans,
  // falling back to a tracked text search when a span is unavailable. Searching
  // the raw source misreports short strings that also occur as a substring
  // earlier in the file (283: "in" inside "settings.scss"), which in turn breaks
  // the ignore directives, since those are correlated by line.
  let lastSearchIndex = 0
  for (const node of nodesToLint) {
    const start = node?.span?.start
    if (typeof start === 'number') {
      // A JSXText span starts right after the preceding tag, so skip its leading
      // whitespace to report the line the visible text actually sits on. The value of
      // a TemplateElement has other line breaks than the file (\r\n is \n in it).
      const offset = node.type === 'JSXText' && typeof node.value === 'string'
        ? node.value.length - node.value.trimStart().length
        : node.type === 'TemplateElement' ? /^(?:\s|\\\r?\n)*/.exec(code.slice(start, node.span.end))![0].length : 0
      const pos = lineColumnFromOffset(code, start + offset)
      if (pos) {
        issues.push({ text: node.value.trim(), line: pos.line, type: 'hardcoded' })
        continue
      }
    }

    // For StringLiterals, the `raw` property includes the quotes ("..."), which is
    // much more unique for searching than the plain `value`.
    const searchText = node.raw ?? node.value

    const position = code.indexOf(searchText, lastSearchIndex)

    if (position > -1) {
      issues.push({
        text: node.value.trim(),
        line: getLineNumber(position),
        type: 'hardcoded',
      })
      lastSearchIndex = position + searchText.length
    }
  }

  return issues
}
