import { parseSync } from '@swc/core'
import type { I18nextToolkitConfig, Logger, Plugin, PluginContext } from './types.js'
import { findKeys } from './extractor/core/key-finder.js'
import {
  blankTextTokens, getObjectPropValueExpression, isSimpleTemplateLiteral, lineColumnFromOffset,
  normalizeSpansToCharIndices, textTokenRanges, unwrapParens
} from './extractor/parsers/ast-utils.js'

export const escapeRegex = (str: string): string => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A key as given on the command line, and where it lives. */
export interface KeyParts {
  namespace: string
  key: string
  fullKey: string
  /** The namespace was written out (`common:title`) */
  explicitNamespace: boolean
}

export interface SourceRename {
  from: KeyParts
  to: KeyParts
  /** Whether a key in the code is the old one, or a plural or context form of it */
  isOldKey: (key: string) => boolean
  /** Whether the translation files of a namespace have the old key */
  hasOldKey: (namespace: string) => boolean
  /** Whether the old key is a group of keys (`title.short`) in the translation files of a namespace */
  isGroup: (namespace: string) => boolean
  /** The segments the new key (or the last part of it) is stored under */
  toSegments: (key: string) => string[]
}

export interface RenamedSource {
  code: string
  /** The number of calls and elements changed */
  changes: number
  /** Where the old key is still used (`file:line:column`), because it can't be renamed there */
  left: string[]
}

interface Edit { start: number, end: number, text: string }

interface Usage {
  ns: string
  key: string
  /** From a `$t()` in the text of the call */
  isNested?: boolean
}

/** A `t()` call or an element with an `i18nKey`. */
interface Site {
  /** Where the call or the opening tag stands */
  span: { start: number, end: number }
  /** The key argument or attribute value */
  key?: any
  /** The arguments of a call */
  args?: any[]
  /** The attributes of an element */
  attributes?: any[]
  /** The namespace the `t` of the call or element is bound to */
  scopeNs?: string
  /** Whether that `t`, or an option, adds a prefix to the key */
  hasKeyPrefix?: boolean
  /** The keys the extractor reads from it */
  usages: Usage[]
  /** What stands next to the key, or where the `t` comes from, is not known */
  opaque?: boolean
}

// ─── Reading a call or an element ───────────────────────────────────────────

/** The expression inside parentheses and type assertions. */
function unwrap (node: any): any {
  let current = unwrapParens(node)
  while (/^Ts(?:As|Satisfies|NonNull|Const|TypeAssertion)/.test(current?.type)) current = unwrapParens(current.expression)
  return current
}

/** The text of a string literal, or of a template literal without expressions. */
function literalText (node: any): string | undefined {
  if (node?.type === 'StringLiteral') return node.value
  if (node?.type === 'TemplateLiteral' && isSimpleTemplateLiteral(node)) return node.quasis[0].cooked
}

/** The string literals a key can come from: `'a'`, `cond ? 'a' : 'b'`, `x || 'a'`, `['a', 'b']`. */
function keyLiterals (expression: any): any[] {
  const node = unwrap(expression)
  if (literalText(node) !== undefined) return [node]
  if (node?.type === 'ConditionalExpression') return [node.consequent, node.alternate].flatMap(keyLiterals)
  if (node?.type === 'BinaryExpression' && /^(?:\|\||\?\?)$/.test(node.operator)) return [node.left, node.right].flatMap(keyLiterals)
  if (node?.type === 'ArrayExpression') return node.elements.flatMap((e: any) => e && !e.spread ? keyLiterals(e.expression) : [])
  return []
}

/** The segments of a selector (`$ => $.a['b']`), and where they stand in the code. */
function selectorPath (expression: any): { segments: string[], start: number, end: number } | undefined {
  const fn = unwrap(expression)
  if (fn?.type !== 'ArrowFunctionExpression') return
  const body = unwrap(fn.body)
  const segments: string[] = []
  let node = body
  while (node?.type === 'MemberExpression') {
    const segment = node.property.type === 'Computed' ? literalText(unwrap(node.property.expression)) : node.property.value
    if (typeof segment !== 'string') return
    segments.unshift(segment)
    node = node.object
  }
  if (segments.length === 0 || node?.type !== 'Identifier' || node.value !== fn.params[0]?.value) return
  return { segments, start: node.span.end, end: body.span.end }
}

const attributeOf = (site: Site, name: string): any =>
  site.attributes?.find(a => a.type === 'JSXAttribute' && a.name.type === 'Identifier' && a.name.value === name)

const attributeValue = (attribute: any): any =>
  attribute?.value?.type === 'JSXExpressionContainer' ? unwrap(attribute.value.expression) : attribute?.value

const optionsOf = (site: Site): any =>
  site.args?.slice(1, 3).map(a => unwrap(a.expression)).find(a => a?.type === 'ObjectExpression')

/** The value of the `ns` option or attribute. */
function nsNodeOf (site: Site): any {
  if (site.attributes) return attributeValue(attributeOf(site, 'ns'))
  const options = optionsOf(site)
  return options && unwrap(getObjectPropValueExpression(options, 'ns'))
}

// ─── Editing it ─────────────────────────────────────────────────────────────

/** `text` as a string literal in the given quotes. */
function quoted (text: string, quote: string): string {
  const escaped = text.replace(/\\/g, '\\\\').replaceAll(quote, `\\${quote}`).replace(/\n/g, '\\n').replace(/\r/g, '\\r')
  return quote + (quote === '`' ? escaped.replaceAll('${', '\\${') : escaped) + quote
}

/** `text` as an attribute value: JSX knows entities, no backslash escapes. */
const quotedAttribute = (text: string, quote: string): string =>
  quote + text.replaceAll(quote, quote === '"' ? '&quot;' : '&#39;') + quote

/** The span of a property of an object literal: swc gives `key: value` and `...spread` none of their own. */
function propertySpan (p: any, code: string): { start: number, end: number } {
  if (p.span) return p.span
  if (p.type === 'SpreadElement') return { start: code.lastIndexOf('...', p.arguments.span.start), end: p.arguments.span.end }
  return { start: p.key.span.start, end: p.value.span.end }
}

/** The first position from `at` on that is neither white space nor in a comment. */
function skipSpaceAndComments (code: string, at: number): number {
  const trivia = /\s+|\/\*[\s\S]*?\*\/|\/\/.*/y
  for (trivia.lastIndex = at; trivia.test(code);) at = trivia.lastIndex
  return at
}

/**
 * Removes a stretch of code with the line it is alone on, or with the space next to it. Lines are never joined: the one
 * before can end in a `//` comment.
 */
function removal (code: string, start: number, end: number): Edit {
  let from = start
  while (/[ \t]/.test(code.charAt(from - 1))) from--
  let to = end
  while (/[ \t]/.test(code.charAt(to))) to++
  const opensLine = from === 0 || /[\r\n]/.test(code.charAt(from - 1))
  const lineBreak = /^(?:\r\n|\r|\n)/.exec(code.slice(to, to + 2))
  if (opensLine && lineBreak) return { start: from, end: to + lineBreak[0].length, text: '' }
  if (opensLine || from === start) return { start, end: to, text: '' }
  // `<Trans ns="common"i18nKey="title">` needs the space
  return { start: /[\w$]/.test(code.charAt(end)) ? start : from, end, text: '' }
}

/** Removes the `ns` option, and the options with it when nothing else is in them. */
function removeNsOption (options: any, args: any[], code: string): Edit {
  const isOnlySpace = (start: number, end: number): boolean => /^[\s,]*$/.test(code.slice(start, end))
  const { properties } = options
  const last = args[args.length - 1].expression
  if (properties.length === 1 && unwrap(last) === options) {
    const before = args[args.length - 2].expression.span.end
    if (isOnlySpace(before, last.span.start)) return { start: before, end: last.span.end, text: '' }
    const next = skipSpaceAndComments(code, last.span.end)
    return removal(code, last.span.start, code[next] === ',' ? next + 1 : last.span.end)
  }
  const index = properties.findIndex((p: any) => (p.type === 'KeyValueProperty' ? p.key.value : p.value) === 'ns')
  const { start, end } = propertySpan(properties[index], code)
  // With the comma after it, or as the last one with the comma before it. A comment before it belongs to the option before.
  const next = skipSpaceAndComments(code, end)
  if (code[next] === ',') return removal(code, start, next + 1)
  const before = index > 0 ? propertySpan(properties[index - 1], code).end : start
  return index > 0 && isOnlySpace(before, start) ? { start: before, end, text: '' } : removal(code, start, end)
}

/** Removes the `ns` option or attribute. */
function removeNs (site: Site, code: string): Edit {
  const attribute = attributeOf(site, 'ns')
  return attribute ? removal(code, attribute.span.start, attribute.span.end) : removeNsOption(optionsOf(site), site.args!, code)
}

/** Writes a namespace to a call or element that has none, or a constant. `keyQuote`: the quotes of its key. */
function setNs (site: Site, code: string, namespace: string, keyQuote?: string): Edit {
  const options = optionsOf(site)
  const constant = nsNodeOf(site)
  if (constant) {
    const isShorthand = options?.properties.includes(constant)
    return { start: constant.span.start, end: constant.span.end, text: (isShorthand ? 'ns: ' : '') + quoted(namespace, "'") }
  }
  if (site.attributes) {
    const { end } = attributeOf(site, 'i18nKey').span
    return { start: end, end, text: ` ns=${quotedAttribute(namespace, '"')}` }
  }
  const ns = `ns: ${quoted(namespace, keyQuote === '"' ? '"' : "'")}`
  if (options?.properties.length === 0) {
    const { start, end } = options.span
    const isEmpty = /^\{\s*\}$/.test(code.slice(start, end))
    return isEmpty ? { start, end, text: `{ ${ns} }` } : { start: start + 1, end: start + 1, text: ` ${ns},` }
  }
  const { end } = options ? propertySpan(options.properties.at(-1), code) : site.args!.at(-1).expression.span
  return { start: end, end, text: options ? `, ${ns}` : `, { ${ns} }` }
}

/** What to do with a call or element that uses the old key. */
interface Plan {
  edits: Edit[]
  /** It still uses the old key: it can't be renamed safely */
  left: boolean
}

/** How to rename the key in one call or element, or `undefined` when it does not use the old key. */
function planSite (site: Site, code: string, rename: SourceRename, config: I18nextToolkitConfig, fileHasBareKey: boolean, constantNs?: string): Plan | undefined {
  const { from, to } = rename
  const nsSeparator = config.extract.nsSeparator ?? ':'

  // The extractor reads no namespace from the key next to an `ns` option, nor from a text such as "Note: this"
  const written = `${from.namespace}${nsSeparator}`
  const usages = site.usages.map(u => from.explicitNamespace && u.key.startsWith(written) ? { ns: from.namespace, key: u.key.slice(written.length) } : u)
  const usedNamespaces = [...new Set(usages.filter(u => rename.isOldKey(u.key)).map(u => u.ns))]
  if (usedNamespaces.length === 0) return undefined

  // 1. The keys: string literals with or without a namespace of their own, or a selector
  const literals = keyLiterals(site.key).map(node => {
    const text = literalText(node)!
    const ns = nsSeparator === false ? undefined : usedNamespaces.find(n => text.startsWith(n + nsSeparator))
    return { node, ns, text: ns === undefined ? text : text.slice(ns.length + String(nsSeparator).length) }
  })
  const selector = selectorPath(site.key)
  /** The call has this one key, nothing next to it: `t('title')`, not `t(isNew ? 'title' : key)` */
  const isOnlyKey = selector !== undefined || (literals.length === 1 && literals[0].node === unwrap(site.key))

  // Under a keyPrefix the call has only the last part of the key: `title` for `x.title`
  const keyPrefixOf = (text: string): string | undefined => {
    if (isOnlyKey) return text && from.key.endsWith(text) ? from.key.slice(0, -text.length) : undefined
    return text === from.key && !site.hasKeyPrefix ? '' : undefined
  }
  const renamed = (text: string): string | undefined => {
    const keyPrefix = keyPrefixOf(text)
    return keyPrefix !== undefined && to.key.startsWith(keyPrefix) ? to.key.slice(keyPrefix.length) || undefined : undefined
  }

  // 2. The namespaces of a key that names none. More than one with `ns: ['common', 'other']`, none when it is not known.
  const nsNode = nsNodeOf(site)
  const nsText = literalText(nsNode)
  const impliedNs = site.scopeNs ?? (config.extract.defaultNS || 'translation')
  let namespaces = literals.some(l => l.ns !== undefined) ? [impliedNs] : usedNamespaces
  if (nsText !== undefined) namespaces = [nsText]
  else if (nsNode?.type === 'ArrayExpression') namespaces = keyLiterals(nsNode).map(n => literalText(n)!)
  // The extractor falls back to the implied one when it can't read `ns: props.ns`
  else if (site.opaque || (nsNode && usedNamespaces.every(ns => ns === impliedNs))) namespaces = constantNs === undefined ? [] : [constantNs]

  /** Whether the old key of these namespaces is the one to rename. `isWritten`: the call itself names the namespace. */
  const isRenamed = (candidates: string[], isWritten: boolean): boolean | 'left' => {
    // Without a namespace on the command line: the default one where a call names one, else whichever is used
    if (!from.explicitNamespace) {
      if (!isWritten || candidates[0] === from.namespace) return true
      return rename.hasOldKey(candidates[0]) && (site.attributes && !to.explicitNamespace ? true : 'left')
    }
    if (candidates.length === 0) return 'left'
    return candidates.includes(from.namespace) && (candidates.some(ns => ns !== from.namespace && rename.hasOldKey(ns)) ? 'left' : true)
  }

  // 3. Where the new namespace can go, when the key moves to another one
  const target = from.explicitNamespace || to.explicitNamespace ? to.namespace : undefined
  const changesNs = target !== undefined && (namespaces.length === 0 || (from.explicitNamespace ? [from.namespace] : namespaces).some(ns => ns !== target))
  const options = optionsOf(site)
  // t('key', options)
  const hasUnknownOptions = !options && site.args !== undefined && site.args.length > 1 &&
    !(site.args.length === 2 && literalText(unwrap(site.args[1].expression)) !== undefined) // t('key', 'Default')
  let nsGoesTo: 'options' | 'key' | undefined
  if (namespaces.length === 0 || (site.attributes && site.hasKeyPrefix)) nsGoesTo = undefined // the extractor reads no keyPrefix next to an `ns` attribute
  else if (nsNode) nsGoesTo = isOnlyKey && nsNode.type !== 'ArrayExpression' ? 'options' : undefined
  else if (namespaces.some(ns => ns !== impliedNs)) nsGoesTo = undefined // from `t('key', options)`, `tOptions` or a hook with two namespaces
  else if (isOnlyKey && !hasUnknownOptions) nsGoesTo = 'options'
  else if (!selector && nsSeparator !== false) nsGoesTo = 'key'

  const plan: Plan = { edits: [], left: false }
  let isReadable = true
  const write = (node: any, text: string): void => {
    const { start, end } = node.span
    const quote = code[start]
    // Never write to a position that is not the string it should be
    if (!/^['"`]$/.test(quote) || code[end - 1] !== quote) isReadable = false
    const isAttribute = site.attributes?.some(a => a.value === node)
    plan.edits.push({ start, end, text: isAttribute ? quotedAttribute(text, quote) : quoted(text, quote) })
  }

  // 4. Write the keys
  let usesOldKey = false
  let renamesOwn = false
  for (const { node, ns, text } of literals) {
    const keyPrefix = keyPrefixOf(text)
    if (keyPrefix === undefined) continue
    usesOldKey = true
    // Already where it should be: `t('other:title')` when `title` moves to `other`
    if (from.key === to.key && (ns === undefined ? !changesNs : ns === target)) continue
    let decision = ns === undefined ? isRenamed(namespaces, nsText !== undefined) : isRenamed([ns], true)
    if (ns !== undefined && !from.explicitNamespace && fileHasBareKey && decision) decision = 'left'
    if (!decision) continue
    const newText = renamed(text)
    const canMove = ns !== undefined || !changesNs || nsGoesTo === 'options' || (nsGoesTo === 'key' && !keyPrefix)
    if (decision === 'left' || newText === undefined || !canMove) {
      plan.left = true
      continue
    }
    const newNs = target ?? ns
    const namesNs = ns === undefined
      ? changesNs && nsGoesTo === 'key'
      : to.explicitNamespace || !from.explicitNamespace || nsNode || site.opaque || impliedNs !== newNs
    write(node, namesNs ? newNs + String(nsSeparator) + newText : newText)
    if (ns === undefined) renamesOwn = true
  }
  if (selector && !(from.key === to.key && !changesNs)) {
    const newText = renamed(selector.segments.join(config.extract.keySeparator || '.'))
    const decision = isRenamed(namespaces, nsText !== undefined)
    if (decision === true && newText !== undefined && (!changesNs || nsGoesTo === 'options')) {
      const path = rename.toSegments(newText).map(s => /^[A-Za-z_$][\w$]*$/.test(s) ? `.${s}` : `[${quoted(s, "'")}]`)
      if (!/[.[\s]/.test(code.charAt(selector.start))) isReadable = false
      plan.edits.push({ start: selector.start, end: selector.end, text: path.join('') })
      renamesOwn = true
    } else if (decision) {
      plan.left = true
    }
  } else if (!usesOldKey && !selector && isRenamed(nsNode ? namespaces : usedNamespaces, nsText !== undefined)) {
    // The key comes from somewhere else: a variable, the children of <Trans>
    plan.left = true
  }

  // 5. Write the namespace
  if (renamesOwn && changesNs && nsGoesTo === 'options') {
    if (nsText !== undefined && impliedNs !== target) write(nsNode, target)
    else plan.edits.push(impliedNs === target ? removeNs(site, code) : setNs(site, code, target, code[literals[0]?.node.span.start]))
  }
  if (!isReadable) return { edits: [], left: true }
  return plan.left || plan.edits.length > 0 ? plan : undefined
}

// ─── Finding them ───────────────────────────────────────────────────────────

/** A stretch of a file that has text instead of code */
interface TextRange {
  start: number
  end: number
  /** The type of the token, or `Comment` */
  type?: string
}

/** What the extractor sees of a file */
interface ScannedFile {
  code: string
  sites: Map<string, Site>
  text: TextRange[]
  /** The keys of comments and of other plugins */
  elsewhere: Usage[]
  /** The strings its constants hold: `NS`, or `NS.common` for an object. `undefined` when a name has two values. */
  constants: Map<string, string | undefined>
  /** Local name to imported name */
  imports: Map<string, string>
}

/** The strings a variable holds, by the expression that reads them. */
function constantsOf (name: string, value: any): Array<[string, string]> {
  const text = literalText(value)
  if (text !== undefined) return [[name, text]]
  if (value?.type !== 'ObjectExpression') return []
  return value.properties.flatMap((p: any): Array<[string, string]> => {
    const member = p.type === 'KeyValueProperty' ? literalText(unwrap(p.value)) : undefined
    return member === undefined ? [] : [[`${name}.${p.key.value}`, member]]
  })
}

/** A call without what changes when a plugin prints the code again: white space, quotes and trailing commas. */
const withoutLayout = (source: string): string =>
  source.replace(/[\s;]+/g, '').replace(/["`]/g, "'").replace(/,(?=[)}\]])/g, '')

/** Where a parsed file has text instead of code: strings, templates, regex literals, JSX text and comments. */
function textAndComments (ast: any, code: string): TextRange[] {
  const tokens = textTokenRanges(ast, code)
  // Line comments that follow each other are one: `// t('title', {`, `//   name`, `// })`
  const comments = blankTextTokens(ast, code, tokens).matchAll(/\/\*[\s\S]*?\*\/|\/\/.*(?:\s*\/\/.*)*/g)
  return [
    ...tokens.map(([start, end, type]) => ({ start, end, type })),
    ...Array.from(comments, m => ({ start: m.index, end: m.index + m[0].length, type: 'Comment' }))
  ]
}

/** Whether an edit would end the string, template, JSX text or comment it is written to. */
function breaksOut ({ start, end, text }: Edit, code: string, range: TextRange): boolean {
  const special = ({
    StringLiteral: [code[range.start], '\\'],
    TemplateElement: ['`', '${', '\\'],
    RegExpLiteral: ['/', '\\'],
    JSXText: ['{', '}', '<', '>'],
    Comment: ['*/']
  } as Record<string, string[]>)[range.type ?? ''] ?? []
  const count = (s: string, part: string): number => s.split(part).length - 1
  return special.some(s => count(text, s) > count(code.slice(start, end), s))
}

/**
 * Parses the call or the opening tag that starts at `start`, up to the first `)` or `>` after `least` that completes it.
 * One inside a string, a comment or a nested call leaves it incomplete, so the parser tells where it ends.
 */
function parseSnippet (text: string, start: number, least: number, isCall: boolean): { node: any, code: string, end: number } | undefined {
  let end = least
  for (let tries = 0; tries < 100; tries++) {
    end = text.indexOf(isCall ? ')' : '>', end + 1)
    if (end === -1) return
    let code = text.slice(start, end + 1)
    if (!isCall && !code.endsWith('/>')) code = `${code.slice(0, -1)}/>`
    try {
      const ast: any = parseSync(code, { syntax: 'typescript', tsx: true })
      normalizeSpansToCharIndices(ast, code)
      const node = ast.body[0]?.expression
      return node?.type === (isCall ? 'CallExpression' : 'JSXElement') ? { node, code, end: end + 1 } : undefined
    } catch {
      // not complete yet
    }
  }
}

/**
 * Reads how the code uses a key, and returns the context values it uses with it and a function that renames it in a file.
 *
 * The calls come from the extractor: a plugin notes each one while the files are walked, with the namespace and key that
 * `extract` reads from it. What the extractor does not see (comments, strings, a `.vue` or `.svelte` file, a file with a
 * syntax error) is searched as text, and each call found there is parsed on its own.
 */
export async function scanSource (config: I18nextToolkitConfig, from: KeyParts, pluralSuffix: RegExp): Promise<{
  contexts: string[]
  renameInFile: (file: string, code: string, rename: SourceRename, isDryRun: boolean) => RenamedSource
}> {
  const nsSeparator = config.extract.nsSeparator ?? ':'
  const contextSeparator = config.extract.contextSeparator ?? '_'
  const defaultNS = config.extract.defaultNS || 'translation'

  const functionName = `(?:${(config.extract.functions || ['t', '*.t']).map(pattern => {
    if (pattern.startsWith('*.')) return `\\b[\\w$]+\\.${escapeRegex(pattern.slice(2))}`
    const start = pattern.startsWith('$') ? '(?<![\\w$])' : '\\b'
    if (pattern.endsWith('.*')) return `${start}${escapeRegex(pattern.slice(0, -2))}\\.[\\w$]+`
    return start + escapeRegex(pattern)
  }).join('|')})`
  const isTranslationFunction = new RegExp(`${functionName}$`)
  const keys = `(?:${[from.fullKey, from.key, `${from.namespace}${nsSeparator || ':'}${from.key}`].map(escapeRegex).join('|')})`
  const keyInText = new RegExp(`(['"\`])${keys}\\1`)
  const usageInText = new RegExp(
    `(?<call>${functionName}\\s*(?:<[^<>()]*>\\s*)?\\([\\s([]*(?:(?<key>(['"\`])${keys}\\3)|[\\w$]+\\s*\\)?\\s*=>))|` +
    `\\bi18nKey=(?:\\{\\s*)?(?<attribute>(['"\`])${keys}\\5)`, 'g')

  const readCall = (node: any, code: string, context?: PluginContext): Site | undefined => {
    if (!node.arguments?.length || !node.callee.span) return
    const name = code.slice(node.callee.span.start, node.callee.span.end).replace(/\s+/g, '').replaceAll('?.', '.')
    if (!isTranslationFunction.test(name) && !context?.getVarFromScope(name)) return
    // `i18n.t`: the scope can belong to the object, as for the extractor
    const names = name.split('.').map((_, i, parts) => parts.slice(0, parts.length - i).join('.'))
    const scope = names.map(n => context?.getVarFromScope(n)).find(Boolean)
    const [first] = node.arguments
    const site: Site = { span: node.span, key: first.spread ? undefined : first.expression, args: node.arguments, scopeNs: scope?.defaultNs, usages: [] }
    const options = optionsOf(site)
    site.hasKeyPrefix = !!(scope?.keyPrefix || (options && getObjectPropValueExpression(options, 'keyPrefix')))
    return site
  }

  const readElement = (node: any, context?: PluginContext): Site => {
    const site: Site = { span: node.opening.span, attributes: node.opening.attributes ?? [], usages: [] }
    site.key = attributeValue(attributeOf(site, 'i18nKey'))
    const t = attributeValue(attributeOf(site, 't'))
    const scope = t?.type === 'Identifier' ? context?.getVarFromScope(t.value) : undefined
    site.scopeNs = scope?.defaultNs
    site.hasKeyPrefix = !!scope?.keyPrefix
    return site
  }

  /** The keys of a call the extractor read none from, as far as the call itself tells them. */
  const usagesOf = (site: Site): Usage[] => {
    if (site.usages.some(u => !u.isNested)) return site.usages
    return [...site.usages, ...writtenUsages(site)]
  }

  const writtenUsages = (site: Site): Usage[] => {
    const written = literalText(nsNodeOf(site))
    const ns = written ?? site.scopeNs ?? defaultNS
    const path = selectorPath(site.key)
    if (path) return [{ ns, key: path.segments.join(config.extract.keySeparator || '.') }]
    return keyLiterals(site.key).map(literal => {
      const [first, ...rest] = nsSeparator ? literalText(literal)!.split(nsSeparator) : [literalText(literal)!]
      return written === undefined && rest.length > 0 ? { ns: first, key: rest.join(String(nsSeparator)) } : { ns, key: literalText(literal)! }
    })
  }

  // What the extractor sees
  const files = new Map<string, ScannedFile>()
  const exported = new Map<string, string | undefined>()
  const contexts = new Set<string>()
  let path = ''
  let code = ''
  let site: Site | undefined
  /** Keeps a call or element once its keys are known, when it can be about the old key. */
  const keepSite = (): void => {
    if (site && usagesOf(site).some(u => u.key.includes(from.key))) files.get(path)?.sites.set(`${site.span.start}-${site.span.end}`, site)
    site = undefined
  }
  const collector: Plugin = {
    name: 'rename-key-usages',
    onLoad (loaded, file) {
      keepSite()
      code = loaded
      path = file
      return undefined
    },
    // Runs right before the extractor submits the keys of the same node
    onVisitNode (node: any, context) {
      keepSite()
      const file = files.get(path)
      if (node.type === 'Module') {
        const hasText = keyInText.test(code) || code.search(usageInText) !== -1
        files.set(path, { code, sites: new Map(), text: hasText ? textAndComments(node, code) : [], elsewhere: [], constants: new Map(), imports: new Map() })
      } else if (node.type === 'CallExpression' || node.type === 'NewExpression') {
        site = readCall(node, code, context)
      } else if (node.type === 'JSXElement') {
        site = readElement(node, context)
      } else if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
        for (const [name, value] of constantsOf(node.id.value, unwrap(node.init))) {
          // Two values for one name: not known
          file?.constants.set(name, file.constants.has(name) && file.constants.get(name) !== value ? undefined : value)
          exported.set(name, exported.has(name) && exported.get(name) !== value ? undefined : value)
        }
      } else if (node.type === 'ImportDeclaration') {
        for (const { local, imported } of node.specifiers) file?.imports.set(local.value, imported?.value ?? local.value)
      }
    },
    onKeySubmitted (k) {
      // Without a node: from a comment (they are read last), or from another plugin
      const usages = site?.usages ?? files.get(path)?.elsewhere
      for (const key of new Set([k.contextBaseKey ?? k.key, k.key])) usages?.push({ ns: String(k.ns), key, isNested: k.nested })
      if (k.contextBaseKey === from.key && k.ns === from.namespace) {
        const rest = k.key.slice(from.key.length).replace(pluralSuffix, '')
        if (rest.startsWith(contextSeparator) && rest.length > contextSeparator.length) contexts.add(rest.slice(contextSeparator.length))
      }
    }
  }
  // Keys that other plugins add at the end belong to no file
  const beforeOthersEnd: Plugin = { name: 'rename-key-end', onEnd () { path = '' } }
  const silent: Logger = { info () {}, warn () {}, error () {} }
  const failed: string[] = []
  try {
    const extract = { ...config.extract, warnOnConflicts: false, warnOnAmbiguousTypes: false }
    await findKeys({ ...config, extract, plugins: [beforeOthersEnd, ...(config.plugins ?? []), collector] }, silent, failed)
  } catch {
    // The files that were not scanned are searched as text
  }
  for (const file of failed) files.delete(file)

  interface TextSite {
    site: Site
    range: TextRange
    /** Where the snippet stands that the positions of the site refer to */
    offset: number
    snippet: string
    /** The call or opening tag as it is written */
    source: string
    /** The same call in what a plugin made of the file, once for each time it stands there */
    seenAs?: Site[]
  }

  /** The calls and elements in a stretch of text. */
  const sitesInText = (code: string, range: TextRange): TextSite[] => {
    let text = code.slice(range.start, range.end)
    // The `//` and `*` before each line of a comment are not part of the call in it
    if (range.type === 'Comment') text = text.replace(/^[ \t]*(?:\/\/+|\*(?!\/))/gm, start => ' '.repeat(start.length))
    return Array.from(text.matchAll(usageInText)).flatMap(match => {
      const { call, key, attribute } = match.groups!
      const least = match.index + match[0].length - 1
      // The tag of an `i18nKey` can have other tags before it: `<Trans components={{ b: <b /> }} i18nKey="title">`
      const starts = [match.index]
      if (!call) for (let i = 0; i < 5; i++) starts[i] = text.lastIndexOf('<', (starts[i - 1] ?? match.index + 1) - 1)
      let at = -1
      let parsed: ReturnType<typeof parseSnippet>
      for (const start of starts) {
        if (parsed || start < 0) break
        at = start
        parsed = parseSnippet(text, at, least, !!call)
      }
      const site = parsed && (call ? readCall(parsed.node, parsed.code) : readElement(parsed.node))
      if (site) {
        // `$t(` and `this.t(` are found from the `t` on
        const before = call ? /[\w$.?]*$/.exec(text.slice(0, at))![0] : ''
        return [{ site, range, offset: range.start + at, snippet: parsed!.code, source: before + text.slice(at, parsed!.end) }]
      }
      // Not JavaScript, like the `{t}` in Svelte's `<Trans {t} i18nKey="title">`: the key alone can still be read
      const string = key ?? attribute
      if (!string) return []
      const span = { start: 0, end: string.length }
      const literal = { type: 'StringLiteral', value: string.slice(1, -1), span }
      const offset = range.start + match.index + match[0].lastIndexOf(string)
      return [{ site: { span, key: literal, attributes: attribute ? [{ value: literal }] : undefined, usages: [], opaque: true }, range, offset, snippet: string, source: string }]
    })
  }

  /** What a constant next to a call holds, as far as the code tells. */
  const constantNsOf = (site: Site, file?: ScannedFile): string | undefined => {
    const node = nsNodeOf(site)
    const name = node?.type === 'MemberExpression' && node.object.type === 'Identifier' ? `${node.object.value}.${node.property.value}` : node?.value
    if (typeof name !== 'string' || !file) return undefined
    const [root, ...rest] = name.split('.')
    const imported = file.imports.get(root)
    const value = file.constants.get(name) ?? (imported === undefined ? undefined : exported.get([imported, ...rest].join('.')))
    // The extractor resolves a name next to a call itself: if it reads another namespace, a parameter hides the constant
    return node.type === 'Identifier' && site.args && value !== (site.scopeNs ?? defaultNS) ? undefined : value
  }

  const renameInFile = (path: string, code: string, rename: SourceRename, isDryRun: boolean): RenamedSource => {
    const { from } = rename
    const file = files.get(path)
    // A plugin can hand the extractor something else than what stands in the file: the script of a .vue file
    const isScanned = file?.code === code
    const sites = [...file?.sites.values() ?? []]
    for (const s of sites) s.usages = usagesOf(s)
    const inText = (isScanned ? file.text : [{ start: 0, end: code.length }]).flatMap(range => sitesInText(code, range))
    const isHere = (ns: string): boolean => !from.explicitNamespace || ns === from.namespace
    const elsewhere = (file?.elsewhere ?? []).filter(u => !u.isNested && rename.isOldKey(u.key))

    // `$t(title)` in a text, or `title.short` when the whole group `title` is renamed
    const usesOtherwise = (s: Site): boolean => s.usages.some(u => isHere(u.ns) && (
      (u.isNested && rename.isOldKey(u.key)) || (u.key.startsWith(from.key + (config.extract.keySeparator ?? '.')) && rename.isGroup(u.ns))))
    // The extractor reads a namespace that does not have the key, and the one that is renamed has it: it can be the one
    // of a `t` that comes from a prop or a provider. Unless the key moves to where the call looks for it.
    const isNewKey = (u: Usage): boolean => u.ns === rename.to.namespace && u.key === rename.to.key
    const canBeHere = (s: Site): boolean => from.explicitNamespace && !nsNodeOf(s) && rename.hasOldKey(from.namespace) &&
      keyLiterals(s.key).some(l => literalText(l) === from.key) && s.usages.every(u => !isHere(u.ns) && !rename.hasOldKey(u.ns) && !isNewKey(u))

    const edits: Edit[] = []
    const left: Array<number | undefined> = []
    let changes = 0
    const add = (plan: Plan, offset = 0): void => {
      if (plan.edits.length > 0) changes++
      for (const e of plan.edits) edits.push({ start: e.start + offset, end: e.end + offset, text: e.text })
    }
    const hasBareKey = [...(isScanned ? sites : []), ...inText.map(t => t.site)].some(s => s.args && literalText(unwrap(s.key)) === from.key)

    // 1. What the extractor sees
    const plans = sites.map(s => {
      const plan = planSite(s, file!.code, rename, config, hasBareKey, constantNsOf(s, file))
      return { s, plan, isLeft: plan?.left || usesOtherwise(s) || canBeHere(s) }
    })
    if (isScanned) {
      for (const { s, plan, isLeft } of plans) {
        if (plan) add(plan)
        if (isLeft) left.push(s.key?.span?.start ?? s.span.start)
      }
      // `// t('title')` belongs to the namespace of the `t` in the file
      const namespaces = new Set(elsewhere.map(u => u.ns))
      for (const { site: s, range } of inText) {
        const namesNs = nsNodeOf(s) || writtenUsages(s).some(u => u.ns !== defaultNS)
        if (range.type === 'Comment' && !namesNs && namespaces.size === 1) s.scopeNs = [...namespaces][0]
      }
    } else {
      // The same call in what the plugin made of the file tells its namespace
      const seen = new Map<string, Site[]>()
      const sourceOf = (s: Site): string => file!.code.slice(s.span.start, s.span.end)
      for (const s of sites) seen.set(withoutLayout(sourceOf(s)), [...seen.get(withoutLayout(sourceOf(s))) ?? [], s])
      const found = new Set(inText.map(t => withoutLayout(t.source)))
      const notFound = plans.filter(({ s, plan, isLeft }) => (plan || isLeft) && !found.has(withoutLayout(sourceOf(s))))
      const rewritten = notFound.filter(({ s }) => !code.includes(sourceOf(s)))
      for (const { s } of notFound) if (!rewritten.some(r => r.s === s)) left.push(code.indexOf(sourceOf(s)))

      // When the plugin rewrote a call, any other one in the file can be it
      let candidates = 0
      for (const t of inText) {
        t.seenAs = seen.get(withoutLayout(t.source))
        if (t.seenAs) continue
        candidates++
        if (rewritten.length > 0) t.site.opaque = true
      }
      if (rewritten.length > candidates) left.push(undefined)
    }

    // 2. What it does not see
    for (const { site: s, range, offset, snippet, seenAs = [s] } of inText) {
      const variants = seenAs.map(({ usages, scopeNs, hasKeyPrefix }): Site => {
        const variant = { ...s, usages, scopeNs, hasKeyPrefix }
        return { ...variant, usages: usagesOf(variant) }
      })
      const [plan, ...others] = variants.map(v => planSite(v, snippet, rename, config, hasBareKey, constantNsOf(v, file)))
      // The same call in two functions, and only one is to be renamed: which one it is can't be told
      const isAmbiguous = others.some(other => JSON.stringify(other) !== JSON.stringify(plan))
      const isBroken = plan?.edits.some(e => breaksOut({ ...e, start: e.start + offset, end: e.end + offset }, code, range))
      if (plan && !isBroken && !isAmbiguous) add(plan, offset)
      if (plan?.left || isBroken || isAmbiguous || variants.some(v => usesOtherwise(v) || (!range.type && canBeHere(v)))) left.push(offset)
    }
    // A key that another plugin adds itself
    if (changes + left.length === 0 && elsewhere.some(u => isHere(u.ns))) left.push(undefined)

    let out = ''
    let position = 0
    const moved: Array<{ end: number, by: number }> = []
    for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
      // A call in a comment that goes away with the `ns` before it
      if (start < position) continue
      out += code.slice(position, start) + text
      position = end
      moved.push({ end, by: text.length - (end - start) })
    }
    out += code.slice(position)

    // Where they stand once the file is written
    const places = left.map(offset => {
      const by = isDryRun || offset === undefined ? 0 : moved.reduce((sum, m) => m.end <= offset ? sum + m.by : sum, 0)
      const at = offset === undefined ? undefined : lineColumnFromOffset(isDryRun ? code : out, offset + by)
      return at ? `${path}:${at.line}:${at.column + 1}` : path
    })
    return { code: out, changes, left: [...new Set(places)] }
  }

  return { contexts: [...contexts], renameInFile }
}
