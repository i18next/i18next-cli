import type { Expression, ObjectExpression, TsType, TemplateLiteral, TsTemplateLiteralType } from '@swc/core'
import type { ASTVisitorHooks } from '../../types.js'
import { dirname, relative, resolve } from 'node:path'
import { returnExpressions, unwrapParens } from './ast-utils.js'

// Whether `next` holds everything `prev` does: every value of a list, every
// member of a map (recursively), or the same primitive.
const covers = (next: any, prev: any): boolean => {
  if (Array.isArray(prev)) {
    const has = new Set(Array.isArray(next) ? next : [])
    return prev.every(v => has.has(v))
  }
  if (prev && typeof prev === 'object') {
    return !!next && typeof next === 'object' && Object.keys(prev).every(k => covers(next[k], prev[k]))
  }
  return next === prev
}

// `(x)`, `x as const`, `x as T`, `x satisfies T` -> `x`
const unwrapExpr = (expr: any): any => {
  while (['ParenthesisExpression', 'TsConstAssertion', 'TsAsExpression', 'TsSatisfiesExpression'].includes(expr?.type)) expr = expr.expression
  return expr
}

// The members nested under `name`: { 'Bar.status': v } -> { status: v }. Member maps
// are never changed once built, so each is split by its first segment only once:
// resolving every `components['schemas'][X]` of an OpenAPI schema stays linear.
const nestedIndex = new WeakMap<Record<string, string[]>, Map<string, Record<string, string[]>>>()
export const nestedMembers = (members: Record<string, string[]> | undefined, name: string): Record<string, string[]> | undefined => {
  if (!members) return undefined
  let index = nestedIndex.get(members)
  if (!index) {
    index = new Map()
    for (const [path, vals] of Object.entries(members)) {
      const dot = path.indexOf('.')
      if (dot < 0) continue
      const head = path.slice(0, dot)
      if (!index.has(head)) index.set(head, {})
      index.get(head)![path.slice(dot + 1)] = vals
    }
    nestedIndex.set(members, index)
  }
  return index.get(name)
}

// `{ a: … }`, `{ 'a': … }`, `{ 200: … }` -> 'a' / '200'
const literalKey = (node: any): string | undefined =>
  node?.type === 'Identifier' || node?.type === 'StringLiteral' ? node.value : node?.type === 'NumericLiteral' ? String(node.value) : undefined

// The member named `key` of a type's member list. Like `nestedMembers`, indexed once per
// list, since `components['schemas'][X]` looks up one of thousands of schemas.
const memberIndex = new WeakMap<any[], Map<string, any>>()
const memberByKey = (members: any[], key: string): any => {
  let index = memberIndex.get(members)
  if (!index) {
    index = new Map()
    for (const m of members) {
      const name = m?.type === 'TsPropertySignature' || m?.type === 'TsMethodSignature' ? literalKey(m.key) : undefined
      if (name !== undefined && !index.has(name)) index.set(name, m)
    }
    memberIndex.set(members, index)
  }
  return index.get(key)
}

// A copy of a type with its type parameters replaced: `(row: TData) => TValue` with
// TData -> Animal gives `(row: Animal) => TValue`
const substituteTypeParams = (node: any, bound: Map<string, any>): any => {
  if (Array.isArray(node)) return node.map(n => substituteTypeParams(n, bound))
  if (!node || typeof node !== 'object') return node
  if (node.type === 'TsTypeReference' && node.typeName?.type === 'Identifier' && !node.typeParams && bound.has(node.typeName.value)) {
    return bound.get(node.typeName.value)
  }
  const copy: any = {}
  for (const key in node) copy[key] = key === 'span' ? node[key] : substituteTypeParams(node[key], bound)
  return copy
}

// An interface's `extends CoreRow<T>` / `extends NS.CoreRow<T>` (SWC: an expression with type
// arguments) -> the type reference `CoreRow<T>` / `NS.CoreRow<T>`
const heritageTypeRef = (heritage: any): any => {
  const entity = (e: any): any => e?.type === 'MemberExpression'
    ? { type: 'TsQualifiedName', left: entity(e.object), right: e.property }
    : e?.type === 'Identifier' ? e : undefined
  const typeName = entity(heritage?.expression)
  return typeName && { type: 'TsTypeReference', span: heritage.span, typeName, typeParams: heritage.typeArguments }
}

// `((row: T) => string) | undefined` -> the function type, if it is the only one
const functionTypeOf = (type: any): any => {
  while (type?.type === 'TsParenthesizedType') type = type.typeAnnotation
  if (type?.type === 'TsFunctionType') return type
  if (type?.type !== 'TsUnionType') return undefined
  const fns = type.types.map(functionTypeOf).filter(Boolean)
  return fns.length === 1 ? fns[0] : undefined
}

// The locals an object pattern binds, from the member map of the object it destructures: the
// values of `{ status }` / `{ status: s = 'A' }`, the members nested under `{ bar }` / `{ bar: b }`,
// and `{ bar: { status } }` the same way one level down (#330)
const patternBindings = (pat: any, members: Record<string, string[]> | undefined): Array<{ name: string, values?: string[], members?: Record<string, string[]> }> =>
  !members
    ? []
    : (pat?.properties ?? []).flatMap((prop: any) => {
        const key = literalKey(prop?.key)
        let local = prop?.type === 'KeyValuePatternProperty' ? prop.value : prop?.key
        if (local?.type === 'AssignmentPattern') local = local.left
        if (key === undefined) return []
        const values = members[key]?.length ? members[key] : undefined
        const nested = values ? undefined : nestedMembers(members, key)
        if (local?.type === 'ObjectPattern') return patternBindings(local, nested)
        return local?.type === 'Identifier' && (values || nested) ? [{ name: local.value, values, members: nested }] : []
      })

// The names a function parameter binds: `options`, `{ a, b: [c] } = {}`, `...rest`, `private d`
const bindingNames = (pat: any): string[] => {
  switch (pat?.type) {
    case 'Identifier': return [pat.value]
    case 'Parameter': return bindingNames(pat.pat)
    case 'TsParameterProperty': return bindingNames(pat.param)
    case 'AssignmentPattern': return bindingNames(pat.left)
    case 'RestElement': return bindingNames(pat.argument)
    case 'ArrayPattern': return pat.elements.flatMap(bindingNames)
    case 'ObjectPattern': return pat.properties.flatMap((p: any) => p.type === 'AssignmentPatternProperty' ? [p.key.value] : bindingNames(p.value ?? p.argument))
    default: return []
  }
}

// A table of values (variables, object maps, enums, functions). Inside a function, a parameter
// hides the entry of its name: `options` there is never an `options` declared elsewhere (#316)
export class ValueTable<V> extends Map<string, V> {
  constructor (private readonly scope: { isParameter (name: string): boolean }) {
    super()
  }

  get (name: string): V | undefined {
    return this.scope.isParameter(name) ? undefined : super.get(name)
  }
}

// `/src/api/github-api.ts`, `.d.ts`, or an import of `./github-api.js` -> `/src/api/github-api`;
// `C:\src\types` -> `C:/src/types`, so `moduleOf` finds its `/index` on Windows too
const moduleKey = (path: string): string => path.replace(/\\/g, '/').replace(/(\.d)?\.[cm]?[jt]sx?$/, '')

/**
 * A cross-file table keyed by declared name. Every entry is also kept under the module that
 * declares it (`/src/api/github-api#components`), and a lookup made while a file is being read
 * first tries where that file gets the name from: the module it imported it from, then its own
 * declaration. The bare name, held by whichever file declared it last, is the fallback, so two
 * generated clients that both declare `components` no longer overwrite each other (#306).
 */
class ModuleTable<V> extends Map<string, V> {
  // declared name -> the modules declaring it
  private declarers: Map<string, Set<string>> = new Map()

  constructor (
    private readonly scope: {
      keysOf (name: string): string[],
      declaringKey (name: string): string | undefined,
      declare (name: string): void,
      isParameter (name: string): boolean,
      guessed (name: string, table: { declarations (name: string): Array<[string, unknown]> }): void
    },
    private readonly holdsValues = false
  ) {
    super()
  }

  get (name: string): V | undefined {
    // Like a ValueTable: a parameter hides the value declared under its name in any file
    if (this.holdsValues && this.scope.isParameter(name)) return undefined
    for (const key of this.scope.keysOf(name)) {
      const value = super.get(key)
      if (value === undefined) continue
      // The bare name holds whichever file declared it last (#327)
      if (!key.includes('#')) this.scope.guessed(key, this)
      return value
    }
    return undefined
  }

  // The module whose declaration `get(name)` returns, if `name` resolves to one
  declaringModule (name: string): string | undefined {
    const key = this.scope.keysOf(name).find(key => key.includes('#') && super.has(key))
    return key?.slice(0, key.lastIndexOf('#'))
  }

  // [module, what it declares] for every module declaring `name`
  declarations (name: string): Array<[string, V]> {
    return [...this.declarers.get(name) ?? []].flatMap(module => {
      const value = super.get(`${module}#${name}`)
      return value === undefined ? [] : [[module, value] as [string, V]]
    })
  }

  // What the bare `name` holds, the declaration read last, unless that is the declaration of a module
  // `passed` accepts: then the last declaration of another module
  lastDeclared (name: string, passed: (module: string) => boolean): V | undefined {
    const value = super.get(name)
    const declarations = this.declarations(name)
    if (!declarations.some(([module, v]) => v === value && passed(module))) return value
    return declarations.filter(([module]) => !passed(module)).at(-1)?.[1]
  }

  has (name: string): boolean {
    return this.scope.keysOf(name).some(key => super.has(key))
  }

  set (name: string, value: V): this {
    const key = this.scope.declaringKey(name)
    if (key) {
      super.set(key, value)
      this.scope.declare(name)
      this.declarers.set(name, (this.declarers.get(name) ?? new Set<string>()).add(key.slice(0, -name.length - 1)))
    }
    return super.set(name, value)
  }

  delete (name: string): boolean {
    const key = this.scope.declaringKey(name)
    if (key) super.delete(key)
    return super.delete(name)
  }
}

/**
 * A type parameter bound while a generic type is read: the string values of its argument (its
 * default, then its constraint, when there is none), and the argument itself with the module and the
 * bindings it was written in, so an object type argument gives its members: `Box<Foo>` with
 * `value: T` has `value.bar` (#377). `fallback` is the default or the constraint behind an argument.
 */
interface TypeParamBinding {
  values: string[]
  node?: any
  module?: string
  outer: Map<string, TypeParamBinding>
  fallback?: TypeParamBinding
}

// `T['a']` / `T[200]` -> 'a' / '200'
const indexedKey = (type: any): string | undefined =>
  type?.indexType?.type === 'TsLiteralType' ? literalKey(type.indexType.literal) : undefined

// Whether replacing `prev` by `next` only adds to it.
const grows = (next: any, prev: any): boolean =>
  prev === undefined || (covers(next, prev) && !covers(prev, next))

// The parts of return expressions that still resolve without the file's local
// bindings: members of enums / objects (`Kind.A`) and calls of other functions.
function crossFileRefs (exprs: any[]): any[] {
  const refs: any[] = []
  const add = (e: any): void => {
    e = unwrapParens(e)
    if (e?.type === 'ConditionalExpression') {
      add(e.consequent)
      add(e.alternate)
    } else if (e?.type === 'MemberExpression' && e.object?.type === 'Identifier') {
      refs.push(e)
    } else if (e?.type === 'CallExpression' && e.callee?.type === 'Identifier') {
      refs.push({ type: 'CallExpression', callee: e.callee, arguments: [] })
    }
  }
  exprs.forEach(add)
  return refs
}

export class ExpressionResolver {
  private hooks: ASTVisitorHooks
  // Per-file symbol table for statically analyzable variables.
  // Maps variableName -> either:
  //  - string[] (possible string values)
  //  - Record<string, string> (object of static string properties)
  private variableTable: Map<string, string[] | Record<string, string>> = new ValueTable(this)

  // Shared (cross-file) table for enums / exported object maps that should persist
  private sharedEnumTable: Map<string, Record<string, string>> = new ModuleTable(this, true)

  // Shared (cross-file) table for string-array constants (e.g. `as const` arrays).
  // Persists across resetFileSymbols() so exported arrays are visible to importers.
  private sharedVariableTable: Map<string, string[]> = new ModuleTable(this, true)

  // Shared (cross-file) table for as-const object maps, `export const LABELS = { … } as const`,
  // so `LABELS.save` and `Object.keys(LABELS)` resolve in importing files.
  private sharedObjectMapTable: Map<string, Record<string, string>> = new ModuleTable(this, true)

  // Shared (cross-file) literal keys of every object declared as `const MAP = { … }`, whatever
  // its values are: the map tables above only hold string values, `keyof typeof MAP` and
  // `Object.keys(MAP)` need all keys (#317).
  private sharedObjectKeysTable: Map<string, string[]> = new ModuleTable(this, true)

  // Shared (cross-file) table for type aliases.
  // Persists across resetFileSymbols() so exported type aliases are visible to importers.
  private sharedTypeAliasTable: Map<string, string[]> = new ModuleTable(this)

  // Shared (cross-file) table for function return-value sets. Populated from
  // both explicit return-type annotations and body-inferred return values so
  // that `t(fn())` / `const x = fn(); t(\`...${x}...\`)` work across files.
  // Persists across resetFileSymbols() just like the other shared tables.
  private sharedFunctionReturnTable: Map<string, string[]> = new ModuleTable(this, true)

  // Temporary per-scope variable overrides, used to inject .map() / .forEach()
  // callback parameters while the callback body is being walked.
  private temporaryVariables: Map<string, string[]> = new Map()

  // Shared (cross-file) table for object-shaped types: interfaces and object
  // type aliases. Maps typeName -> { memberName: possible string values }.
  // e.g. `interface IProps { size: ChangeType }` -> { IProps: { size: ['all','next'] } }
  private objectTypeTable: Map<string, Record<string, string[]>> = new ModuleTable(this)
  // Raw TS member nodes of local interfaces / object type aliases, keyed by type name.
  private objectTypeMembersRaw: ModuleTable<any[]> = new ModuleTable(this)
  // The bases of an interface as type references, `interface Row<T> extends CoreRow<T>, Plain`
  // → [`CoreRow<T>`, `Plain`], and the interfaces whose bases are being read (see withInherited)
  private interfaceBases: ModuleTable<any[]> = new ModuleTable(this)
  private inheriting: Set<string> = new Set()
  // Set while a generic interface or type alias is captured with only its defaults and constraints:
  // inherited members are left out there and read when the type is used with arguments. TanStack
  // Table's dozens of generic interfaces extending each other took seconds over the pre-scan rounds.
  private capturingGeneric = 0

  // Temporary per-scope bindings for identifiers holding an object-shaped type,
  // e.g. `function f(props: IProps)` -> { props: { size: ['all','next'] } }.
  private temporaryObjectVariables: Map<string, Record<string, string[]>> = new Map()

  // Identifiers holding an array of an object-shaped type, e.g.
  // `items: IProps[]` -> { items: { size: ['all','next'] } }, so that the
  // callback parameter of `items.map(...)` can be bound to the element type.
  private arrayElementMembers: Map<string, Record<string, string[]>> = new Map()

  // Shared (cross-file) table of renaming imports: localName -> declaredName,
  // e.g. `import { ResourceStatus as Status }` -> { Status: 'ResourceStatus' }.
  // Every other table is keyed by the *declared* name, so without this a type
  // referenced through an alias resolves to nothing.
  private sharedImportAliases: Map<string, string> = new Map()

  // Shared (cross-file) namespace names: `import * as Types`, `export * as Types`. Their
  // members are declared under their own names, so `Types.COLORS` resolves as `COLORS`.
  private sharedNamespaceNames: Set<string> = new Set()

  // Type parameters of generic object types, e.g. `type Base<T> = { type: T }`.
  private objectTypeParams: Map<string, any[]> = new ModuleTable(this)
  // Type parameters bound while a generic type is being resolved (see TypeParamBinding)
  private typeParamBindings: Map<string, TypeParamBinding> = new Map()
  // Generic type aliases whose body is not an object literal, `type Ext<T> = T & { a: boolean }`,
  // read again with the arguments of each use (#377)
  private genericAliases: ModuleTable<{ params: any[], body: any }> = new ModuleTable(this)
  // The generic aliases and object types being read with arguments, `module#name@memberDepth` (see
  // instantiate and resolveTypeMembers)
  private instantiating: Set<string> = new Set()

  // Shared (cross-file) member maps of functions returning an object type,
  // e.g. `const getAnimal = (): Animal => …` -> { getAnimal: { type: ['DUCK', 'DOG'] } }
  private sharedFunctionReturnMembers: Map<string, Record<string, string[]>> = new ModuleTable(this, true)

  // Per-file identifiers holding an object type, from their annotation or from the
  // function they were initialised by: `const animal = getAnimal()` -> { animal: { type: [...] } }
  private objectVariables: Map<string, Record<string, string[]>> = new ValueTable(this)

  // Per-file object literals by variable, so `const params = { count }; t('key', params)`
  // reads its options like an inline object (#307)
  private objectLiterals: Map<string, ObjectExpression> = new ValueTable(this)

  // Set while the pre-scan runs. Captures that read other declarations queue a
  // replay here, because what they read may be declared in a file scanned later.
  public recording = false
  private replays: Array<() => void> = []
  private replaying = false
  private grew = false
  private memberDepth = 0
  // Nested object members are flattened to dotted paths (`{ 'Foo.Bar.status': [...] }`), up to
  // this many levels below a declared or indexed type, so recursive types stay small
  // (`extract.maxTypeDepth`).
  public maxMemberDepth = 5

  // The module being read (its path without extension), and where each module gets its
  // names from (see ModuleTable)
  private currentModule: string | undefined
  private knownModules: Set<string> = new Set()
  // module -> local name -> { from: the import's resolved path, if it is one of this project, name: the declared name }
  private fileImports: Map<string, Map<string, { from?: string, name: string }>> = new Map()
  // module -> exported name -> the same for its re-exports: `export { ABC as Letters } from './abc'`
  private fileExports: Map<string, Map<string, { from?: string, name: string }>> = new Map()
  // module -> the paths it re-exports everything of: `export * from './abc'`
  private fileStarExports: Map<string, string[]> = new Map()
  // module -> namespace import's local name -> the import's resolved path
  private fileNamespaces: Map<string, Map<string, string>> = new Map()
  // `module#name` of every name a module declares (variable, type, interface, enum, function), also
  // when its value isn't captured: it shadows the same names declared in other files (#307, #327)
  private declaredKeys: Set<string> = new Set()
  // module -> its file, for messages
  private moduleFiles: Map<string, string> = new Map()
  // `exportKey` results: a declaration found stays found, one not found may be in a file the
  // pre-scan has not read yet, so misses are only kept once it is done
  private exportKeyCache: Map<string, string | undefined> = new Map()
  private preScanned = false
  // The parameters of the functions being read, innermost last
  private parameters: string[] = []
  // tsconfig `paths`, `@api` -> `/abs/src/api`
  public pathAliases: Record<string, string> = {}
  // `extract.warnOnAmbiguousTypes`: collect the names the extraction pass had to guess (see `guessed`)
  public warnOnAmbiguous = false
  public ambiguities: string[] = []
  private checkedAmbiguous: Map<object, Set<string>> = new Map()

  constructor (hooks: ASTVisitorHooks) {
    this.hooks = hooks
  }

  public setCurrentFile (file: string): void {
    this.currentModule = moduleKey(resolve(file))
    this.knownModules.add(this.currentModule)
    this.moduleFiles.set(this.currentModule, file)
  }

  // `./api/github-api` / `@api/github-api` imported in the current file -> its path, or undefined
  // for a package or anything else that isn't a file of this project
  private importPath (source: string): string | undefined {
    if (!this.currentModule) return undefined
    if (source.startsWith('.')) return moduleKey(resolve(dirname(this.currentModule), source))
    for (const [alias, path] of Object.entries(this.pathAliases)) {
      if (source === alias || source.startsWith(`${alias}/`)) return moduleKey(resolve(path, `.${source.slice(alias.length)}`))
    }
    return undefined
  }

  // The scanned module an import path points to: the file itself or its `index`
  private moduleOf (path: string): string | undefined {
    return [path, `${path}/index`].find(m => this.knownModules.has(m))
  }

  // ModuleTable: the keys `name` read in the current file may be stored under, most specific first
  public keysOf (name: string): string[] {
    // `GH.components` through `import * as GH from './github-api'`, which may be a barrel
    const at = name.lastIndexOf('#')
    if (at >= 0) {
      const key = this.exportKey(name.slice(0, at), name.slice(at + 1))
      return [key ?? name.slice(at + 1)]
    }
    if (!this.currentModule) return [name]
    const imported = this.fileImports.get(this.currentModule)?.get(name)
    const key = imported && this.exportKey(imported.from, imported.name)
    if (key) return [key]
    // The bare name holds whichever file declared it last: a guess, only made for a name this file
    // neither declares nor imports from a file that does (a global, a package, an unscanned file) (#307, #327)
    const own = `${this.currentModule}#${name}`
    return this.declaredKeys.has(own) ? [own] : [own, name]
  }

  /**
   * The key of the declaration of `name` exported by the module at `path`: in that module, or in the
   * module it re-exports it from, `export { ABC } from './abc'` / `export * from './abc'` (#327)
   */
  private exportKey (path: string | undefined, name: string): string | undefined {
    const id = `${path}#${name}`
    if (this.exportKeyCache.has(id)) return this.exportKeyCache.get(id)
    const key = this.findExportKey(path, name, new Set())
    if (key || this.preScanned) this.exportKeyCache.set(id, key)
    return key
  }

  // ponytail: one search per imported name, cached; nested barrels of thousands of modules make it ~2x slower
  // than direct imports, a per-module export map (built once the pre-scan is done) if that ever matters
  private findExportKey (path: string | undefined, name: string, seen: Set<string>): string | undefined {
    const module = path && this.moduleOf(path)
    const key = `${module}#${name}`
    if (!module || seen.has(key)) return undefined
    seen.add(key)
    if (this.declaredKeys.has(key)) return key
    // `export { ABC } from './abc'`, or `import { ABC } from './abc'; export { ABC }`
    const via = this.fileExports.get(module)?.get(name) ?? this.fileImports.get(module)?.get(name)
    const found = via && this.findExportKey(via.from, via.name, seen)
    if (found) return found
    for (const from of this.fileStarExports.get(module) ?? []) {
      const starred = this.findExportKey(from, name, seen)
      if (starred) return starred
    }
    return undefined
  }

  // Whether `module` imports `name` under another name: its own declaration of `name` then wraps the imported one
  private wrapsImport (module: string, name: string): boolean {
    for (const imported of this.fileImports.get(module)?.values() ?? []) if (imported.name === name) return true
    return false
  }

  // Record that the current file declares `name`, whether or not its value is captured
  public declare (name: string): void {
    if (this.currentModule) this.declaredKeys.add(`${this.currentModule}#${name}`)
  }

  /**
   * ModuleTable: `name`, read in the current file, resolved to whichever file declared it last. With
   * `warnOnAmbiguous`, the extraction pass records it in `ambiguities` when several files declare it
   * differently (#327).
   */
  public guessed (name: string, table: { declarations (name: string): Array<[string, unknown]> }): void {
    if (!this.warnOnAmbiguous || this.recording || this.replaying || !this.currentModule) return
    const declared = this.fileImports.get(this.currentModule)?.get(name)?.name ?? name
    const checked = this.checkedAmbiguous.get(table) ?? new Set<string>()
    this.checkedAmbiguous.set(table, checked)
    if (checked.has(`${this.currentModule}#${declared}`)) return
    checked.add(`${this.currentModule}#${declared}`)
    // a file wrapping the imported `declared` under its own name is never the one meant (#387)
    const found = table.declarations(declared).filter(([module]) => declared === name || !this.wrapsImport(module, declared))
    // AST nodes of identical declarations differ only by their position, unions only by their order
    const variants = new Set(found.map(([, value]) => JSON.stringify(value, (k, v) =>
      k === 'span' || k === 'ctxt' ? undefined : Array.isArray(v) && v.every(x => typeof x === 'string') ? [...v].sort() : v)))
    if (variants.size < 2) return
    const fileOf = (module: string) => relative(process.cwd(), this.moduleFiles.get(module) ?? module)
    const file = fileOf(this.currentModule)
    const msg = `Cannot tell which "${declared}" ${file} means: ${found.map(([module]) => fileOf(module)).join(', ')} declare it differently, ` +
      `and ${file} neither declares it nor imports it from a file the extractor can follow. Keys built from it may come from the wrong one.`
    if (!this.ambiguities.includes(msg)) this.ambiguities.push(msg)
  }

  // A cross-file table of values that knows which module a name is imported from, for ScopeManager
  public valueTable<V> (): Map<string, V> {
    return new ModuleTable<V>(this, true)
  }

  // ValueTable / ModuleTable: whether `name` is a parameter of a function being read
  public isParameter (name: string): boolean {
    return this.parameters.includes(name)
  }

  /**
   * Hide the values declared under the names of `fn`'s parameters while its body is read.
   * Call the returned function when leaving it.
   */
  public enterParameters (fn: any): () => void {
    const names: string[] = (fn?.params ?? []).flatMap(bindingNames)
    this.parameters.push(...names)
    return () => { this.parameters.length -= names.length }
  }

  // ModuleTable: the key a declaration made in the current file is also stored under
  public declaringKey (name: string): string | undefined {
    return this.currentModule && !name.includes('#') ? `${this.currentModule}#${name}` : undefined
  }

  // Replays run after every file was read: run each in the file it was recorded in
  private inCurrentFile (fn: () => void): () => void {
    const module = this.currentModule
    return () => this.inModule(module, fn)
  }

  // Run `fn` as if `module` were being read, so the names in its type nodes resolve to its own
  // declarations and imports, not to those of the file that imported them (#330)
  private inModule<T> (module: string | undefined, fn: () => T): T {
    const saved = this.currentModule
    this.currentModule = module ?? saved
    try {
      return fn()
    } finally {
      this.currentModule = saved
    }
  }

  /**
   * `Color` / `Types.Color` / `NS.Inner.Color` -> 'Color'. Declarations are looked up by their
   * own name, so a qualified name resolves by its last part, whatever namespace holds it, and
   * through a namespace import of a module (`GH.components`) by that module's declaration.
   */
  public typeRefName (type: any): string | undefined {
    const typeName = type?.typeName
    if (typeName?.type === 'Identifier') return typeName.value
    if (typeName?.type !== 'TsQualifiedName') return undefined
    const name = typeName.right?.value
    const from = typeName.left?.type === 'Identifier' && this.currentModule ? this.fileNamespaces.get(this.currentModule)?.get(typeName.left.value) : undefined
    const module = from && this.moduleOf(from)
    return module && name ? `${module}#${name}` : name
  }

  /**
   * Clear per-file captured variables. Enums / shared maps are kept.
   */
  public resetFileSymbols (): void {
    this.variableTable.clear()
    this.temporaryVariables.clear()
    this.arrayElementMembers.clear()
    this.objectVariables.clear()
    this.objectLiterals.clear()
    this.parameters = []
  }

  /**
   * Call once every file has been pre-scanned. Captures ran in file order, so one
   * that refers to a declaration in a later file (`type Kind = Base | 'extra'`
   * with `Base` declared further down the list) came out short. They are replayed
   * against the complete tables until nothing grows, then renaming imports are
   * mirrored.
   */
  public finishPreScan (): void {
    this.resetFileSymbols()
    // Mirroring onto import aliases writes bare names only; each replay restores its own file
    this.currentModule = undefined
    // ponytail: each round fixes one more link of a chain declared against file order; 10 is plenty
    for (let round = 0; round < 10; round++) {
      this.applyImportAliases()
      this.grew = false
      this.replaying = true
      for (const replay of this.replays) replay()
      this.replaying = false
      if (!this.grew) break
    }
    this.applyImportAliases()
    this.replays = []
    this.resetFileSymbols()
    this.preScanned = true
  }

  /**
   * Write an entry of a cross-file table. While replaying, an entry only grows:
   * a replayed declaration has lost its file's local bindings and must not shrink
   * what the pre-scan resolved, and two same-named declarations in different files
   * must not keep overwriting each other.
   */
  private setShared<V> (table: Map<string, V>, name: string, value: V): void {
    if (this.replaying) {
      if (!grows(value, table.get(name))) return
      this.grew = true
    }
    table.set(name, value)
  }

  /**
   * Capture a VariableDeclarator node to record simple statically analyzable
   * initializers (string literals, object expressions of string literals,
   * template literals and simple concatenations).
   *
   * This is called during AST traversal before deeper walking so later
   * identifier/member-expression usage can be resolved.
   *
   * @param node - VariableDeclarator-like node (has .id and .init)
   */
  captureVariableDeclarator (node: any): void {
    try {
      if (!node || !node.id) return

      // ── ArrayPattern id: `const [x, y] = fn<T>(...)` ────────────────────────
      // Handles `const [state] = useState<'a'|'b'>('a')` or similar generic calls
      // where the type argument is a finite string-literal union.
      if (node.id.type === 'ArrayPattern' && node.init) {
        const init = node.init
        // Unwrap await / as-expressions
        let callExpr: any = init
        while (callExpr?.type === 'AwaitExpression') callExpr = callExpr.argument
        while (
          callExpr?.type === 'TsConstAssertion' ||
          callExpr?.type === 'TsAsExpression' ||
          callExpr?.type === 'TsSatisfiesExpression'
        ) callExpr = callExpr.expression

        if (callExpr?.type === 'CallExpression') {
          const typeArgs =
            callExpr.typeArguments?.params ??
            callExpr.typeParameters?.params ??
            []
          if (typeArgs.length > 0) {
            const vals = this.resolvePossibleStringValuesFromType(typeArgs[0])
            if (vals.length > 0) {
              // Bind each array-pattern element: first element is the state variable
              for (const el of node.id.elements) {
                if (!el) continue
                const ident = el.type === 'Identifier' ? el : (el.type === 'AssignmentPattern' && el.left?.type === 'Identifier' ? el.left : null)
                if (ident) {
                  this.variableTable.set(ident.value, vals)
                }
                break // only bind the first element (the state value, not the setter)
              }
            }
          }
        }
        return
      }

      // ── ObjectPattern id: `const { unit } = rate` / `const { type } = getAnimal()`
      // Bind each destructured local to the source object's property values.
      if (node.id.type === 'ObjectPattern' && node.init) {
        const map = node.init.type === 'Identifier' ? this.getObjectMap(node.init.value) : undefined
        // ponytail: the typed members or else the literal's, never a merged copy, so nestedMembers keeps its index on big OpenAPI types
        const members = this.objectMembersOf(node.init) ?? (map && Object.fromEntries(Object.entries(map).map(([k, v]) => [k, [v]])))
        // `const { bar } = props` -> `bar.status`, like `const bar = props.bar` (#330)
        for (const { name, values, members: nested } of patternBindings(node.id, members)) {
          if (values) this.variableTable.set(name, values)
          if (nested) {
            this.objectVariables.set(name, nested)
            this.arrayElementMembers.set(name, nested)
          }
        }
        return
      }

      // only handle simple identifier bindings like `const x = ...`
      if (node.id.type !== 'Identifier') return
      const name = node.id.value
      this.declare(name)

      // `const items: IProps[] = …` → remember the element's member map so
      // `items.map(({ size }) => …)` can bind the callback parameter.
      const idTypeAnnotation = this.extractTypeAnnotation(node.id)
      if (idTypeAnnotation) {
        const elementMembers = this.resolveArrayElementMembers(idTypeAnnotation)
        if (elementMembers) this.arrayElementMembers.set(name, elementMembers)
      }

      // `const animal: Animal = …` / `const animal = getAnimal()` → `animal.type`
      // resolves to the member's values.
      const objMembers = (idTypeAnnotation && this.resolveTypeMembers(idTypeAnnotation)) ||
        (node.init && this.objectMembersOf(node.init))
      if (objMembers) this.objectVariables.set(name, objMembers)

      // pattern 1:
      // Handle `declare const x: 'a' | 'b'` and `declare const x: SomeUnion`
      // where there is no initializer but a TypeScript type annotation.
      if (!node.init) {
        const typeAnnotation = this.extractTypeAnnotation(node.id)
        if (typeAnnotation) {
          const vals = this.resolvePossibleStringValuesFromType(typeAnnotation)
          if (vals.length > 0) {
            this.variableTable.set(name, vals)
          }
        }
        return
      }

      const init = node.init

      // Unwrap TS type assertion wrappers before inspecting the shape of the initializer.
      // `{ ... } as const` → TsConstAssertion; `x as Type` → TsAsExpression; etc.
      // We need the raw expression to detect ObjectExpression and ArrowFunctionExpression.
      const unwrappedInit = unwrapExpr(init)

      // ObjectExpression -> map of string props
      if (unwrappedInit.type === 'ObjectExpression' && Array.isArray(unwrappedInit.properties)) {
        this.objectLiterals.set(name, unwrappedInit)
        const map: Record<string, string> = {}
        const keys: string[] = []
        for (const p of unwrappedInit.properties as any[]) {
          if (!p || p.type !== 'KeyValueProperty') continue
          const keyNode = p.key
          const keyName = keyNode?.type === 'Identifier' ? keyNode.value : keyNode?.type === 'StringLiteral' ? keyNode.value : undefined
          if (!keyName) continue
          keys.push(keyName)
          const valExpr = p.value
          const vals = this.resolvePossibleStringValuesFromExpression(valExpr)
          // Only capture properties that we can statically resolve to a single string.
          if (vals.length === 1) {
            map[keyName] = vals[0]
          }
        }
        if (keys.length > 0) this.sharedObjectKeysTable.set(name, keys)
        // If at least one property was resolvable, record the partial map.
        if (Object.keys(map).length > 0) {
          this.variableTable.set(name, map)
          this.sharedObjectMapTable.set(name, map)
          return
        }
      }

      // ArrayExpression -> list of string values
      // Handles `const OPTS = ['a', 'b', 'c'] as const`
      if (unwrappedInit.type === 'ArrayExpression' && Array.isArray(unwrappedInit.elements)) {
        const vals = this.arrayLiteralValues(unwrappedInit)
        if (vals) {
          this.variableTable.set(name, vals)
          // Also share so importing files can see this array
          this.sharedVariableTable.set(name, vals)
          return
        }

        // Array of object literals — `const UNITS = [{ unit: 'day' }, …] as const`.
        // Collect each property's possible values so `UNITS.map(({ unit }) => …)`
        // and `for (const { unit } of UNITS)` can bind the destructured names.
        const members = this.arrayLiteralMembers(unwrappedInit)
        if (members) {
          this.arrayElementMembers.set(name, members)
          return
        }
      }

      // For other initializers, try to resolve to one-or-more strings.
      // Also check the type annotation: when the type resolves to a broader set
      // (e.g. an enum type), prefer it over the single initializer value.
      // Example: `const status: Status = Status.New` — the init resolves to ["new"]
      // but the type annotation `Status` resolves to ["new", "active", "done"].
      const vals = this.resolvePossibleStringValuesFromExpression(init)
      const typeAnnotation = this.extractTypeAnnotation(node.id)
      if (typeAnnotation) {
        const typeVals = this.resolvePossibleStringValuesFromType(typeAnnotation)
        if (typeVals.length > vals.length) {
          this.variableTable.set(name, typeVals)
          return
        }
      }
      if (vals.length > 0) {
        this.variableTable.set(name, vals)
        return
      }

      // pattern 3 (arrow function variant): `const fn = (): 'a' | 'b' => ...`
      if (unwrappedInit.type === 'ArrowFunctionExpression' || unwrappedInit.type === 'FunctionExpression') {
        this.captureFunctionReturn(name, unwrappedInit)
      }
    } catch {
      // be silent - conservative only
    }
  }

  /**
   * Capture a TypeScript type alias so that `declare const x: AliasName` can
   * be resolved to its string union members later.
   *
   * Handles: `type Foo = 'a' | 'b' | 'c'`
   *
   * SWC node shapes: `TsTypeAliasDeclaration` / `TsTypeAliasDecl`
   */
  captureTypeAliasDeclaration (node: any): void {
    try {
      const name: string | undefined = node?.id?.type === 'Identifier' ? node.id.value : undefined
      if (!name) return
      this.declare(name)
      // SWC puts the actual type in `.typeAnnotation`
      const tsType = node.typeAnnotation ?? node.typeAnn
      if (!tsType) return
      if (this.recording) this.replays.push(this.inCurrentFile(() => this.captureTypeAliasDeclaration(node)))
      const params = node.typeParams?.parameters
      // `type IProps = { size: ChangeType }` — object shape, not a string union.
      if (tsType.type === 'TsTypeLiteral') {
        if (!this.replaying) this.setObjectTypeRaw(name, tsType.members, params)
        const members = this.withDeclaredParams(params, () => this.collectObjectTypeMembers(tsType.members))
        if (members) this.setShared(this.objectTypeTable, name, members)
        return
      }
      // What follows is the alias used without arguments; `Ext<Foo>` reads the body again (instantiate)
      if (params?.length && !this.replaying) this.genericAliases.set(name, { params, body: tsType })
      const vals = this.withDeclaredParams(params, () => this.resolvePossibleStringValuesFromType(tsType))
      if (vals.length > 0) {
        // Also share so importing files can resolve this alias by name
        this.setShared(this.sharedTypeAliasTable, name, vals)
        return
      }
      // `type Animal = Duck | Dog`, `type Duck = Base<'DUCK'> & { fly: true }`
      const members = this.withDeclaredParams(params, () => this.resolveTypeMembers(tsType))
      if (members) this.setShared(this.objectTypeTable, name, members)
    } catch {
      // noop
    }
  }

  /**
   * Record renaming imports (`import { X as Y } from '...'`) so that `Y` can be
   * resolved back to the declaration of `X` once every file has been pre-scanned.
   *
   * SWC node shape: `ImportDeclaration.specifiers[] -> ImportSpecifier { local, imported }`,
   * where `imported` is null for a non-renaming import (nothing to record then).
   */
  captureImportDeclaration (node: any): void {
    try {
      const module = this.currentModule
      const from = typeof node?.source?.value === 'string' ? this.importPath(node.source.value) : undefined
      // `export * from './abc'`
      if (node?.type === 'ExportAllDeclaration') {
        if (module && from) this.fileStarExports.set(module, [...this.fileStarExports.get(module) ?? [], from])
        return
      }
      // `import { ABC } from …` / `export { ABC } from …`: local or exported name -> where it is declared
      const table = node?.type === 'ImportDeclaration' ? this.fileImports : node?.source ? this.fileExports : undefined
      const imports = module && table ? (table.get(module) ?? new Map()) : undefined
      if (imports) table!.set(module!, imports)
      for (const spec of node?.specifiers ?? []) {
        // `import * as Types from …` / `export * as Types from …`
        if (spec?.type === 'ImportNamespaceSpecifier' && spec.local?.value) {
          this.sharedNamespaceNames.add(spec.local.value)
          if (from) {
            if (!this.fileNamespaces.has(this.currentModule!)) this.fileNamespaces.set(this.currentModule!, new Map())
            this.fileNamespaces.get(this.currentModule!)!.set(spec.local.value, from)
          }
        }
        if (spec?.type === 'ExportNamespaceSpecifier' && spec.name?.value) this.sharedNamespaceNames.add(spec.name.value)
        // `export { ABC as Letters } from './abc'`
        if (spec?.type === 'ExportSpecifier' && spec.orig?.value) imports?.set(spec.exported?.value ?? spec.orig.value, { from, name: spec.orig.value })
        if (spec?.type !== 'ImportSpecifier') continue
        const local: string | undefined = spec.local?.value
        const imported: string | undefined = spec.imported?.value ?? local
        if (local && imported && local !== imported) this.sharedImportAliases.set(local, imported)
        // `import { components as githubComponents } from './github-api'` → that module's `components`
        if (local && imported) imports?.set(local, { from, name: imported })
      }
    } catch {
      // noop
    }
  }

  /**
   * `Types.COLORS` → `COLORS` when `Types` is a namespace import (also one renamed by
   * `import { Types as T }` from a barrel); any other expression is returned as is.
   */
  public unwrapNamespace (expr: any): any {
    if (expr?.type !== 'MemberExpression' || expr.object?.type !== 'Identifier' || expr.property?.type !== 'Identifier') return expr
    const ns = expr.object.value
    if (!this.sharedNamespaceNames.has(this.sharedImportAliases.get(ns) ?? ns)) return expr
    // `GH.components` with `import * as GH from './github-api'` → that module's `components`
    const from = this.currentModule ? this.fileNamespaces.get(this.currentModule)?.get(ns) : undefined
    const module = from && this.moduleOf(from)
    return { type: 'Identifier', value: module ? `${module}#${expr.property.value}` : expr.property.value, span: expr.span }
  }

  // The variable a `typeof` names: `typeof LABELS`, or `typeof Types.LABELS` through a namespace import
  private typeQueryName (exprName: any): string | undefined {
    if (exprName?.type === 'TsQualifiedName') {
      return this.unwrapNamespace({ type: 'MemberExpression', object: exprName.left, property: exprName.right })?.value
    }
    return exprName?.value ?? exprName?.name
  }

  /**
   * Mirror every declaration captured under its declared name onto the local
   * names it was imported as. Must run after the pre-scan pass has seen all
   * files, since an alias may be read before the declaring file is parsed.
   *
   * Only the cross-file tables are mirrored; the per-file ones are cleared
   * again on the next `resetFileSymbols()`.
   */
  public applyImportAliases (): void {
    const tables = [
      this.sharedTypeAliasTable,
      this.sharedEnumTable,
      this.sharedVariableTable,
      this.sharedObjectMapTable,
      this.sharedFunctionReturnTable,
      this.sharedFunctionReturnMembers,
      this.objectTypeTable,
      this.objectTypeMembersRaw,
      this.objectTypeParams,
      this.genericAliases,
      this.interfaceBases,
    ] as Array<ModuleTable<any>>
    for (const [local, declared] of this.sharedImportAliases) {
      // `local` is read through this mirror where the extractor cannot follow the import (a package, a file it
      // does not scan): never as a file's own `declared` that wraps the imported one, `import { TableProps as
      // LibTableProps }` next to `interface TableProps<T>`, whatever name that file imports it under (#387)
      const importing = (module: string) => this.wrapsImport(module, declared)
      for (const table of tables) {
        const value = table.lastDeclared(declared, importing)
        // A replayed declaration may have grown since it was last mirrored
        if (value !== undefined && grows(value, table.get(local))) table.set(local, value)
      }
    }
  }

  /**
   * Capture a TypeScript interface so that parameters typed by it
   * (`function f({ size }: IProps)` / `f(props: IProps)`) can resolve their
   * members to string-literal unions.
   *
   * SWC node shape: `TsInterfaceDeclaration` with `body.body` members.
   */
  captureInterfaceDeclaration (node: any): void {
    try {
      const name: string | undefined = node?.id?.type === 'Identifier' ? node.id.value : undefined
      if (!name) return
      this.declare(name)
      if (this.recording) this.replays.push(this.inCurrentFile(() => this.captureInterfaceDeclaration(node)))
      const params = node.typeParams?.parameters
      const bases = (node.extends ?? []).map(heritageTypeRef).filter(Boolean)
      if (!this.replaying && Array.isArray(node?.body?.body)) {
        this.setObjectTypeRaw(name, node.body.body, params)
        if (bases.length > 0) this.interfaceBases.set(name, bases)
        else this.interfaceBases.delete(name)
      }
      // A generic interface gets its inherited members when it is used with arguments (resolveTypeMembers)
      const members = this.withDeclaredParams(params, () =>
        this.withInherited(name, bases, node?.body?.body, this.collectObjectTypeMembers(node?.body?.body)))
      if (members) this.setShared(this.objectTypeTable, name, members)
    } catch {
      // noop
    }
  }

  private setObjectTypeRaw (name: string, members: any[], params: any[] | undefined): void {
    this.objectTypeMembersRaw.set(name, members)
    if (params?.length) this.objectTypeParams.set(name, params)
    else this.objectTypeParams.delete(name)
    // an interface sets its bases after this; an object type alias has none
    this.interfaceBases.delete(name)
  }

  /**
   * Run `fn` with the parameters of a generic type bound to their arguments,
   * falling back to each one's default and then its constraint, so that
   * `type Base<T extends Kind> = { type: T }` used bare has `type: Kind`.
   * An argument is read where it is written, in the current module with the
   * current bindings; a default or a constraint where the type is declared
   * (`declaredIn`), with the parameters before it. `fn` sees only the type's
   * own parameters.
   */
  private withTypeParams<T> (params: any[] | undefined, args: any[] | undefined, fn: () => T, declaredIn = this.currentModule): T {
    if (!params?.length) return fn()
    const outer = this.typeParamBindings
    const caller = this.currentModule
    const own = new Map<string, TypeParamBinding>()
    for (const [i, p] of params.entries()) {
      const declared = p.default ?? p.constraint
      const fallback: TypeParamBinding | undefined = declared && { values: [], node: declared, module: declaredIn, outer: new Map(own) }
      const fallbackValues = () => fallback ? (fallback.values = this.readIn(fallback.module, fallback.outer, () => this.resolvePossibleStringValuesFromType(declared))) : []
      const arg = args?.[i]
      const values = arg ? this.resolvePossibleStringValuesFromType(arg) : []
      // An argument that gives nothing, `WithNone<K>` with a function's own `K extends Kind`,
      // stands for any value of the constraint, as when the type is used bare
      const binding: TypeParamBinding = arg
        ? { values: values.length > 0 ? values : fallbackValues(), node: arg, module: caller, outer, fallback }
        : { values: fallbackValues(), node: declared, module: declaredIn, outer: fallback?.outer ?? outer }
      if (p.name?.value) own.set(p.name.value, binding)
    }
    return this.readIn(this.currentModule, own, fn)
  }

  // A declaration read on its own, with its type parameters bound to their defaults and constraints;
  // for a generic one, inherited members are left out meanwhile (see capturingGeneric)
  private withDeclaredParams<T> (params: any[] | undefined, fn: () => T): T {
    if (!params?.length) return fn()
    this.capturingGeneric++
    try {
      return this.withTypeParams(params, undefined, fn)
    } finally {
      this.capturingGeneric--
    }
  }

  // Run `fn` in `module` with `bindings`, as when reading a type where it is written
  private readIn<T> (module: string | undefined, bindings: Map<string, TypeParamBinding>, fn: () => T): T {
    const saved = this.typeParamBindings
    this.typeParamBindings = bindings
    try {
      return this.inModule(module, fn)
    } finally {
      this.typeParamBindings = saved
    }
  }

  /**
   * The member map of an object held by `expr`: a parameter typed by an interface
   * (`props`), a variable holding an object type (`animal`) or a call of a
   * function returning one (`getAnimal()`).
   */
  private objectMembersOf (expr: any): Record<string, string[]> | undefined {
    expr = this.unwrapNamespace(unwrapParens(expr))
    if (expr?.type === 'OptionalChainingExpression') return this.objectMembersOf(expr.base)
    // `(row as Animal).type`, `row satisfies Animal`, `<Animal>row`: the members of the named type
    if (expr?.type === 'TsAsExpression' || expr?.type === 'TsSatisfiesExpression' || expr?.type === 'TsTypeAssertion') {
      return this.resolveTypeMembers(expr.typeAnnotation) ?? this.objectMembersOf(expr.expression)
    }
    if (expr?.type === 'Identifier') return this.temporaryObjectVariables.get(expr.value) ?? this.objectVariables.get(expr.value)
    const callee = this.unwrapNamespace(expr?.callee)
    if (expr?.type === 'CallExpression' && callee?.type === 'Identifier') return this.sharedFunctionReturnMembers.get(callee.value)
    // `deepObject.Foo.Bar` → the members nested under `Foo.Bar`
    if (expr?.type === 'MemberExpression') {
      const prop = expr.property
      const name = prop?.type === 'Computed' ? literalKey(prop.expression) : prop?.type === 'Identifier' ? prop.value : undefined
      return name === undefined ? undefined : nestedMembers(this.objectMembersOf(expr.object), name)
    }
    return undefined
  }

  /**
   * Build `{ memberName: possibleStringValues }` for an object-shaped type
   * (interface body or object type-literal members). Only members whose type
   * resolves to a finite string set are kept; returns undefined when none do.
   */
  private collectObjectTypeMembers (members: any[]): Record<string, string[]> | undefined {
    if (!Array.isArray(members) || this.memberDepth >= this.maxMemberDepth) return undefined
    const map: Record<string, string[]> = {}
    for (const m of members) {
      if (!m || m.type !== 'TsPropertySignature') continue
      const memberName = literalKey(m.key)
      if (!memberName) continue
      const tsType = m.typeAnnotation?.typeAnnotation ?? m.typeAnnotation
      if (!tsType) continue
      const vals = this.resolvePossibleStringValuesFromType(tsType)
      if (vals.length > 0) {
        map[memberName] = vals
        continue
      }
      // `Bar: { status: '201' | '400' }` → `Bar.status`, and the element of
      // `items: Item[]` the same way so `props.items.map(({ size }) => …)` binds
      this.memberDepth++
      let nested: Record<string, string[]> | undefined
      try {
        nested = this.resolveTypeMembers(tsType) ?? this.resolveArrayElementMembers(tsType)
      } finally {
        this.memberDepth--
      }
      for (const [path, v] of Object.entries(nested ?? {})) {
        if (path.split('.').length < this.maxMemberDepth) map[`${memberName}.${path}`] = v
      }
    }
    return Object.keys(map).length > 0 ? map : undefined
  }

  /**
   * Resolve a type annotation that refers to an object shape (interface, object
   * type alias, or inline type literal) to its member → string values map.
   */
  public getObjectTypeMembersRaw (name: string): any[] | undefined {
    return this.objectTypeMembersRaw.get(name)
  }

  /**
   * The parameter types of the function member `memberName` of an object type, with the
   * type's arguments put in: `accessorFn` of `ColumnDef<Animal>`, declared
   * `accessorFn?: (row: TData) => TValue`, gives [Animal]. Types the callbacks of
   * `const col: ColumnDef<Animal> = { accessorFn: (row) => … }` as TypeScript does (#376).
   */
  public memberParamTypes (tsType: any, memberName: string): any[] | undefined {
    try {
      while (tsType?.type === 'TsParenthesizedType') tsType = tsType.typeAnnotation
      let members: any[] | undefined
      const bound = new Map<string, any>()
      if (tsType?.type === 'TsTypeLiteral') members = tsType.members
      const name = tsType?.type === 'TsTypeReference' ? this.typeRefName(tsType) : undefined
      if (name) {
        // ponytail: interfaces and object type aliases only, no `extends`, utility types or intersections
        members = this.objectTypeMembersRaw.get(name)
        const args = tsType.typeParams?.params ?? []
        // A missing argument takes its default, then its constraint: `TValue = unknown`
        const params: any[] = this.objectTypeParams.get(name) ?? []
        params.forEach((p, i) => {
          const fallback = p.default ?? p.constraint
          const arg = args[i] ?? (fallback && substituteTypeParams(fallback, bound))
          if (p.name?.value) bound.set(p.name.value, arg ?? { type: 'TsKeywordType', kind: 'unknown' })
        })
      }
      const member = Array.isArray(members) ? memberByKey(members, memberName) : undefined
      const fn = member?.type === 'TsMethodSignature' ? member : functionTypeOf(member?.typeAnnotation?.typeAnnotation)
      if (!fn) return undefined
      // The function's own `<T>` hides the type's
      for (const p of fn.typeParams?.parameters ?? []) bound.delete(p.name?.value)
      // ponytail: the declaring module's own names resolve by their bare name in the caller's file
      return (fn.params ?? []).map((p: any) => {
        const type = p?.typeAnnotation?.typeAnnotation
        return type && bound.size > 0 ? substituteTypeParams(type, bound) : type
      })
    } catch {}
    return undefined
  }

  /**
   * `own`, the members an interface declares, over the members it inherits from `bases`:
   * `interface Row<T> extends CoreRow<T>` has CoreRow's `original` with T bound as for Row (#380).
   * Runs in the module declaring the interface, with its parameters bound. A member the interface
   * declares itself replaces an inherited one, as in TypeScript. Interfaces that extend each other
   * stop at the second visit at the same member depth.
   */
  private withInherited (name: string, bases: any[] | undefined, ownRaw: any[] | undefined, own: Record<string, string[]> | undefined): Record<string, string[]> | undefined {
    // ponytail: inherited members are read for the type itself and one level down (`row.original`,
    // `props.row.original`), not for `cell.row.original`: TanStack Table's generic interfaces
    // extend each other so widely that every level took the 386 ms of material-react-table's
    // and TanStack's declaration files up by about 230 ms. Nothing is cached either, so a diamond of
    // generic interfaces many levels deep costs 2^depth per use; real libraries are flat.
    if (!bases?.length || this.memberDepth > 1 || this.capturingGeneric > 0) return own
    const reading = `${this.currentModule}#${name}@${this.memberDepth}`
    if (this.inheriting.has(reading)) return own
    this.inheriting.add(reading)
    try {
      const declared = new Set((ownRaw ?? []).map((m: any) => literalKey(m?.key)).filter((k: any) => k !== undefined))
      const merged: Record<string, string[]> = {}
      for (const base of bases) {
        for (const [path, vals] of Object.entries(this.resolveTypeMembers(base) ?? {})) {
          if (!declared.has(path.split('.')[0])) merged[path] = vals
        }
      }
      Object.assign(merged, own)
      return Object.keys(merged).length > 0 ? merged : undefined
    } finally {
      this.inheriting.delete(reading)
    }
  }

  // The members of the argument bound to a type parameter, read where the argument is written,
  // else those of its default or constraint
  private boundMembers (bound: TypeParamBinding): Record<string, string[]> | undefined {
    const members = bound.node ? this.readIn(bound.module, bound.outer, () => this.resolveTypeMembers(bound.node)) : undefined
    return members ?? (bound.fallback && this.boundMembers(bound.fallback))
  }

  /**
   * Read the body of a generic type alias that is not an object literal with the arguments of
   * one use, in the module declaring it: `Ext<Foo>` with `type Ext<T> = T & { added: boolean }`
   * reads `T & { added: boolean }` with T bound to Foo (#377). undefined when `name` is no such
   * alias, null for an alias used in its own body at the same member depth: `type Rec<T> = T | Rec<T>`
   * adds nothing more, while `next: Chain<T>` is read one level deeper, up to `maxMemberDepth`.
   */
  private instantiate<R> (name: string, args: any[], fn: (body: any) => R): R | undefined | null {
    const alias = this.genericAliases.get(name)
    if (!alias) return undefined
    const module = this.genericAliases.declaringModule(name)
    const reading = `${module}#${name}@${this.memberDepth}`
    if (this.instantiating.has(reading)) return null
    this.instantiating.add(reading)
    try {
      return this.withTypeParams(alias.params, args, () => this.inModule(module, () => fn(alias.body)), module)
    } finally {
      this.instantiating.delete(reading)
    }
  }

  public resolveTypeMembers (tsType: any): Record<string, string[]> | undefined {
    try {
      if (!tsType) return undefined
      if (tsType.type === 'TsParenthesizedType') return this.resolveTypeMembers(tsType.typeAnnotation)
      // `components['schemas']['Pet']` → Pet's members, else the members nested under `schemas.Pet`
      if (tsType.type === 'TsIndexedAccessType') {
        const target = this.indexedAccessTarget(tsType)
        if (target) return this.inModule(target.module, () => this.resolveTypeMembers(target.node))
        const key = indexedKey(tsType)
        return key === undefined ? undefined : nestedMembers(this.resolveTypeMembers(tsType.objectType), key)
      }
      if (tsType.type === 'TsTypeLiteral') {
        return this.collectObjectTypeMembers(tsType.members)
      }
      // `Duck | Dog`, `Base<'DUCK'> & { fly: true }` → every member with the values
      // it has in any of the parts (`animal.type` → 'DUCK' | 'DOG')
      if (tsType.type === 'TsUnionType' || tsType.type === 'TsIntersectionType') {
        const merged: Record<string, string[]> = {}
        for (const part of tsType.types) {
          for (const [member, vals] of Object.entries(this.resolveTypeMembers(part) ?? {})) {
            merged[member] = [...new Set([...(merged[member] ?? []), ...vals])]
          }
        }
        return Object.keys(merged).length > 0 ? merged : undefined
      }
      const name = tsType.type === 'TsTypeReference' ? this.typeRefName(tsType) : undefined
      if (name) {
        // `value: T` inside `Box<Foo>` → Foo's members
        const bound = !tsType.typeParams ? this.typeParamBindings.get(name) : undefined
        if (bound) return this.boundMembers(bound)
        const args = tsType.typeParams?.params
        // `Ext<Foo>` with `type Ext<T> = T & { added: boolean }` → Foo's members and `added`
        const instance = args?.length ? this.instantiate(name, args, body => this.resolveTypeMembers(body)) : undefined
        if (instance !== undefined) return instance ?? undefined
        // `Base<'DUCK'>` → instantiate the generic type's members with the argument; a generic
        // interface with bases also bare, `Row` with `Row<T = Animal> extends CoreRow<T>`, as its
        // capture left the inherited members out
        const params = this.objectTypeParams.get(name)
        const bases = params ? this.interfaceBases.get(name) : undefined
        if (params && (args?.length || bases)) {
          const module = this.objectTypeMembersRaw.declaringModule(name)
          // Read again inside its own reading at the same member depth, `iconSize: Props<T>['size']` in
          // `Props<T>`, the type gives the members it was captured with, below (#387). The arguments stay
          // out of the key: `label?: Field<'short'>['value']` inside `Field<T>` gets the captured members
          // too, as growing arguments (`N<N<T>>['k']`) would read on without end
          const reading = `${module}#${name}@${this.memberDepth}`
          if (!this.instantiating.has(reading)) {
            const raw = this.objectTypeMembersRaw.get(name) ?? []
            this.instantiating.add(reading)
            try {
              return this.withTypeParams(params, args, () => this.inModule(module, () =>
                this.withInherited(name, bases, raw, this.collectObjectTypeMembers(raw))), module)
            } finally {
              this.instantiating.delete(reading)
            }
          }
        }
        // `Omit<Foo, 'type'>`, `Pick<Foo, 'status'>`, `Partial<Foo>` → Foo's members, without or only the named ones
        if (args?.length && ['Omit', 'Pick', 'Partial', 'Required', 'Readonly', 'NonNullable'].includes(name)) {
          const members = this.resolveTypeMembers(args[0])
          if (!members || (name !== 'Omit' && name !== 'Pick')) return members
          const keys = new Set(this.resolvePossibleStringValuesFromType(args[1]))
          const kept = Object.entries(members).filter(([path]) => keys.has(path.split('.')[0]) === (name === 'Pick'))
          return kept.length > 0 ? Object.fromEntries(kept) : undefined
        }
        return this.objectTypeTable.get(name)
      }
    } catch {}
    return undefined
  }

  /**
   * Resolve a type annotation for an array of an object shape (`IProps[]`,
   * `Array<IProps>`, `ReadonlyArray<IProps>`) to the element's member map, so
   * that `items.map(({ size }) => …)` can bind the callback parameter.
   */
  public resolveArrayElementMembers (tsType: any): Record<string, string[]> | undefined {
    try {
      if (!tsType) return undefined
      if (tsType.type === 'TsArrayType') {
        return this.resolveTypeMembers(tsType.elemType)
      }
      if (tsType.type === 'TsTypeOperator' && tsType.op === 'readonly') {
        return this.resolveArrayElementMembers(tsType.typeAnnotation)
      }
      if (tsType.type === 'TsTypeReference' && tsType.typeName?.type === 'Identifier') {
        const name = tsType.typeName.value
        if (name !== 'Array' && name !== 'ReadonlyArray') return undefined
        const arg = tsType.typeParams?.params?.[0] ?? tsType.typeArguments?.params?.[0]
        return this.resolveTypeMembers(arg)
      }
    } catch {}
    return undefined
  }

  /**
   * The type node an indexed access picks, found by walking the declared members:
   * `operations['getPet']['responses'][200]` → that response's type. Resolving it from
   * there gives it the full depth instead of what is left below `operations`.
   * Generic types are left to the flattened tables, which bind their parameters.
   */
  private indexedAccessTarget (type: any): { node: any, module?: string } | undefined {
    const key = indexedKey(type)
    if (key === undefined) return undefined
    let obj = type.objectType
    let module = this.currentModule
    while (obj?.type === 'TsParenthesizedType') obj = obj.typeAnnotation
    if (obj?.type === 'TsIndexedAccessType') ({ node: obj, module } = this.indexedAccessTarget(obj) ?? {})
    // The node and the module whose declarations its names refer to
    return this.inModule(module, () => {
      const name = obj?.type === 'TsTypeReference' && !obj.typeParams ? this.typeRefName(obj) : undefined
      const members = obj?.type === 'TsTypeLiteral'
        ? obj.members
        : name && !this.objectTypeParams.has(name) && !this.typeParamBindings.has(name) ? this.objectTypeMembersRaw.get(name) : undefined
      if (name) module = this.objectTypeMembersRaw.declaringModule(name) ?? module
      const member = Array.isArray(members) ? memberByKey(members, key) : undefined
      const node = member?.typeAnnotation?.typeAnnotation ?? member?.typeAnnotation
      return node && { node, module }
    })
  }

  // `['day', 'hour']` -> ['day', 'hour']
  private arrayLiteralValues (arr: any): string[] | undefined {
    const vals: string[] = []
    for (const elem of arr.elements ?? []) {
      if (!elem?.expression) continue
      const resolved = this.resolvePossibleStringValuesFromExpression(elem.expression)
      if (resolved.length === 1) vals.push(resolved[0])
    }
    return vals.length > 0 ? vals : undefined
  }

  // `[{ unit: 'day' }, { unit: 'hour' }]` -> { unit: ['day', 'hour'] }
  private arrayLiteralMembers (arr: any): Record<string, string[]> | undefined {
    const members: Record<string, string[]> = {}
    for (const elem of arr.elements ?? []) {
      const objExpr = unwrapExpr(elem?.expression)
      if (objExpr?.type !== 'ObjectExpression') continue
      for (const p of (objExpr.properties ?? []) as any[]) {
        if (p?.type !== 'KeyValueProperty') continue
        const keyName = p.key?.type === 'Identifier' || p.key?.type === 'StringLiteral' ? p.key.value : undefined
        if (!keyName) continue
        const resolved = this.resolvePossibleStringValuesFromExpression(p.value)
        if (resolved.length !== 1) continue
        const list = members[keyName] ??= []
        if (!list.includes(resolved[0])) list.push(resolved[0])
      }
    }
    return Object.keys(members).length > 0 ? members : undefined
  }

  /**
   * The values an iterated array holds: a known constant (`QUARTERS.map(…)`), an
   * inline literal (`([1, 2, 3, 4] as const).map(…)`) or a typed member (`props.colors`).
   */
  public arrayValuesOf (expr: any): string[] | undefined {
    expr = this.unwrapNamespace(unwrapExpr(expr))
    if (expr?.type === 'Identifier') return this.getVariableValues(expr.value)
    if (expr?.type === 'ArrayExpression') return this.arrayLiteralValues(expr)
    // `props.colors` where `colors: Color[]`
    if (expr?.type === 'MemberExpression') {
      const vals = this.resolvePossibleStringValuesFromExpression(expr)
      return vals.length > 0 ? vals : undefined
    }
    return undefined
  }

  /**
   * The element member map of an iterated array of objects: a typed or constant
   * identifier (`items: IProps[]`), an inline literal (`[{ unit: 'day' }]`) or a
   * typed member (`props.items`).
   */
  public arrayMembersOf (expr: any): Record<string, string[]> | undefined {
    expr = this.unwrapNamespace(unwrapExpr(expr))
    if (expr?.type === 'Identifier') return this.arrayElementMembers.get(expr.value)
    if (expr?.type === 'ArrayExpression') return this.arrayLiteralMembers(expr)
    // `props.items` where `items: Item[]`
    if (expr?.type === 'MemberExpression') return this.objectMembersOf(expr)
    return undefined
  }

  /**
   * Bind an identifier to the member map of its array element type
   * (`items: IProps[]`).
   */
  public setArrayElementMembers (name: string, members: Record<string, string[]>): void {
    this.arrayElementMembers.set(name, members)
  }

  public deleteArrayElementMembers (name: string): void {
    this.arrayElementMembers.delete(name)
  }

  /**
   * Temporarily bind an identifier to an object-shaped type's members, so that
   * `props.size` inside the function body resolves to the member's values.
   */
  public setTemporaryObjectVariable (name: string, members: Record<string, string[]>): void {
    this.temporaryObjectVariables.set(name, members)
  }

  public deleteTemporaryObjectVariable (name: string): void {
    this.temporaryObjectVariables.delete(name)
  }

  /**
   * Bind the locals of a destructuring parameter or loop variable to the members of the object it
   * destructures while its body is walked. Returns what unbinds them, or undefined if none is bound.
   */
  public bindPattern (pat: any, members: Record<string, string[]> | undefined): (() => void) | undefined {
    const bound = patternBindings(pat, members)
    for (const { name, values, members: nested } of bound) {
      if (values) this.temporaryVariables.set(name, values)
      if (nested) {
        // `({ items }: Props)` -> `items.map(({ kind }) => …)` as well as `({ bar }: Props)` -> `bar.status`
        this.temporaryObjectVariables.set(name, nested)
        this.arrayElementMembers.set(name, nested)
      }
    }
    if (bound.length === 0) return undefined
    return () => bound.forEach(({ name, values }) => {
      if (values) return this.temporaryVariables.delete(name)
      this.temporaryObjectVariables.delete(name)
      this.arrayElementMembers.delete(name)
    })
  }

  /**
   * Capture the return-type annotation of a function declaration so that
   * `t(fn())` calls can be expanded to all union members.
   *
   * Handles both `function f(): 'a' | 'b' { ... }` and
   * `const f = (): 'a' | 'b' => ...` (the arrow-function form is captured
   * via captureVariableDeclarator when the init is an ArrowFunctionExpression).
   *
   * SWC node shapes: `FunctionDeclaration` / `FnDecl`
   */
  captureFunctionDeclaration (node: any): void {
    try {
      const name: string | undefined = node?.identifier?.value ?? node?.id?.value
      if (!name) return
      this.declare(name)
      // SWC places the return type annotation in `.function.returnType` (FunctionDeclaration)
      // or directly in `.returnType` (FunctionExpression / ArrowFunctionExpression).
      this.captureFunctionReturn(name, node.function ?? node)
    } catch {
      // noop
    }
  }

  /**
   * Record what a function returns: string values for `t(fn())`, and the members
   * of an object return type for `fn().type` / `const x = fn(); x.type`.
   */
  private captureFunctionReturn (name: string, fn: any): void {
    const rawReturnType = fn.returnType ?? fn.typeAnnotation
    // Unwrap TsTypeAnnotation wrapper if present. Explicit annotations are
    // authoritative: if the author declared the return type we trust it,
    // even when it resolves to [] (e.g. plain `string`). Falling back to
    // body inference in that case would invent keys the author deliberately
    // opted out of.
    const returnType = rawReturnType?.typeAnnotation ?? rawReturnType
    // No annotation: infer from body. Mirrors TS's own return-type
    // inference for functions like:
    //   function getCurrentAppType() {
    //     if (...) return OrganizationType.ROUTING;
    //     if (...) return OrganizationType.CONTRACTOR;
    //   }
    const exprs = returnType ? [] : returnExpressions(fn)
    // The body is read inside the function, where its parameters hide the values
    // declared under their names (#316)
    const leaveParameters = this.enterParameters(fn)
    let vals: string[]
    let refs: any[]
    try {
      vals = returnType
        ? this.resolvePossibleStringValuesFromType(returnType)
        : [...new Set(exprs.flatMap(e => this.resolvePossibleStringValuesFromExpression(e)))]
      // A replay has lost the file's local bindings, so it re-resolves only the
      // return type, or the returned enum / object members and calls of other
      // functions, kept as small nodes so no function body stays in memory.
      // It runs outside the function, so none of them may go through a parameter.
      refs = this.recording ? crossFileRefs(exprs).filter(e => !this.isParameter((e.object ?? e.callee).value)) : []
    } finally {
      leaveParameters()
    }
    if (vals.length > 0) this.variableTable.set(name, vals)

    const store = (): void => {
      const all = returnType
        ? this.resolvePossibleStringValuesFromType(returnType)
        : [...new Set([...vals, ...refs.flatMap(e => this.resolvePossibleStringValuesFromExpression(e))])]
      if (all.length > 0) this.setShared(this.sharedFunctionReturnTable, name, all)
      const members = returnType && this.resolveTypeMembers(returnType)
      if (members) this.setShared(this.sharedFunctionReturnMembers, name, members)
    }
    store()
    if (this.recording && (returnType || refs.length > 0)) this.replays.push(this.inCurrentFile(store))
  }

  /**
   * Extract a raw TsType node from an identifier's type annotation.
   * SWC may wrap it in a `TsTypeAnnotation` node — this unwraps it.
   */
  private extractTypeAnnotation (idNode: any): any | undefined {
    const raw = idNode?.typeAnnotation
    if (!raw) return undefined
    // TsTypeAnnotation wrapper -> .typeAnnotation holds the actual TsType
    if (raw.type === 'TsTypeAnnotation') return raw.typeAnnotation
    return raw
  }

  /**
   * Temporarily bind a variable name to a set of string values.
   * Used by ast-visitors to inject .map()/.forEach() callback parameters.
   * Call deleteTemporaryVariable() after walking the callback body.
   */
  public setTemporaryVariable (name: string, values: string[]): void {
    this.temporaryVariables.set(name, values)
  }

  /**
   * Remove a previously-injected temporary variable binding.
   */
  public deleteTemporaryVariable (name: string): void {
    this.temporaryVariables.delete(name)
  }

  /**
   * Resolve a TypeScript type annotation to its possible string values.
   * Used by ast-visitors to capture function parameter type annotations
   * (e.g. `field: "name" | "age"`) as temporary variable bindings.
   */
  public resolveTypeToStringValues (tsType: any): string[] {
    try {
      return this.resolvePossibleStringValuesFromType(tsType)
    } catch {
      return []
    }
  }

  /**
   * Return the array values stored for a variable name, checking all tables.
   * Returns undefined if the name is not a known string array.
   */
  public getVariableValues (name: string): string[] | undefined {
    const tmp = this.temporaryVariables.get(name)
    if (tmp) return tmp
    const v = this.variableTable.get(name)
    if (Array.isArray(v)) return v
    return this.sharedVariableTable.get(name)
  }

  /** The object literal `expr` is, inline or through a variable of this file, or undefined. */
  public objectLiteralOf (expr: any): ObjectExpression | undefined {
    expr = unwrapExpr(expr)
    if (expr?.type === 'ObjectExpression') return expr
    return expr?.type === 'Identifier' ? this.objectLiterals.get(expr.value) : undefined
  }

  /**
   * Return the as-const object map stored for a variable name.
   * Returns undefined if the name is not a known object map.
   * Checks per-file variableTable first, then sharedEnumTable (for enums).
   */
  public getObjectMap (name: string): Record<string, string> | undefined {
    const v = this.variableTable.get(name)
    if (v && !Array.isArray(v) && typeof v === 'object') return v as Record<string, string>
    return this.sharedObjectMapTable.get(name) ?? this.sharedEnumTable.get(name)
  }

  /** All keys of an object map, also those whose value is not a string, or of an enum. */
  public getObjectKeys (name: string): string[] | undefined {
    const keys = this.sharedObjectKeysTable.get(name)
    if (keys) return keys
    const map = this.getObjectMap(name)
    return map ? Object.keys(map) : undefined
  }

  /**
   * Capture a TypeScript enum declaration so members can be resolved later.
   * Accepts SWC node shapes like `TsEnumDeclaration` / `TSEnumDeclaration`.
   *
   * Enums are stored in the shared table so they are available across files.
   */
  captureEnumDeclaration (node: any): void {
    try {
      if (!node || !node.id || !Array.isArray(node.members)) return
      const name = node.id.type === 'Identifier' ? node.id.value : undefined
      if (!name) return
      this.declare(name)
      const map: Record<string, string> = {}
      for (const m of node.members) {
        if (!m || !m.id) continue
        const keyNode = m.id
        const memberName = keyNode.type === 'Identifier' ? keyNode.value : keyNode.type === 'StringLiteral' ? keyNode.value : undefined
        if (!memberName) continue
        const init = (m as any).init ?? (m as any).initializer
        if (init && init.type === 'StringLiteral') {
          map[memberName] = init.value
        }
      }
      if (Object.keys(map).length > 0) {
        this.sharedEnumTable.set(name, map)
      }
    } catch {
      // noop
    }
  }

  /**
   * Resolves an expression to one or more possible context string values that can be
   * determined statically from the AST. This is a wrapper around the plugin hook
   * `extractContextFromExpression` and {@link resolvePossibleStringValuesFromExpression}.
   *
   * @param expression - The SWC AST expression node to resolve
   * @returns An array of possible context string values that the expression may produce.
   */
  resolvePossibleContextStringValues (expression: Expression): string[] {
    const strings = this.hooks.resolvePossibleContextStringValues?.(expression) ?? []
    return [...strings, ...this.resolvePossibleStringValuesFromExpression(expression)]
  }

  /**
   * Resolves an expression to one or more possible key string values that can be
   * determined statically from the AST. This is a wrapper around the plugin hook
   * `extractKeysFromExpression` and {@link resolvePossibleStringValuesFromExpression}.
   *
   * @param expression - The SWC AST expression node to resolve
   * @returns An array of possible key string values that the expression may produce.
   */
  resolvePossibleKeyStringValues (expression: Expression): string[] {
    const strings = this.hooks.resolvePossibleKeyStringValues?.(expression) ?? []
    return [...strings, ...this.resolvePossibleStringValuesFromExpression(expression)]
  }

  /**
   * Resolves an expression to one or more possible string values that can be
   * determined statically from the AST.
   *
   * Supports:
   * - StringLiteral -> single value (filtered to exclude empty strings for context)
   * - NumericLiteral -> single value
   * - BooleanLiteral -> single value
   * - ConditionalExpression (ternary) -> union of consequent and alternate resolved values
   * - TemplateLiteral -> union of all possible string values
   * - The identifier `undefined` -> empty array
   *
   * For any other expression types (identifiers, function calls, member expressions,
   * etc.) the value cannot be determined statically and an empty array is returned.
   *
   * @param expression - The SWC AST expression node to resolve
   * @param returnEmptyStrings - Whether to include empty strings in the result
   * @returns An array of possible string values that the expression may produce.
   */
  private resolvePossibleStringValuesFromExpression (expression: Expression, returnEmptyStrings = false): string[] {
    // `t(('key'))` / `t(cond ? 'a' : ('b'))`: parens are just a wrapper node (#295).
    // `Types.COLORS` with `import * as Types` → `COLORS`
    expression = this.unwrapNamespace(unwrapParens(expression))
    // `pet.category?.kind` → `pet.category.kind`
    if ((expression as any).type === 'OptionalChainingExpression') {
      return this.resolvePossibleStringValuesFromExpression((expression as any).base, returnEmptyStrings)
    }

    // Support selector-style arrow functions used by the selector API:
    // e.g. ($) => $.path.to.key  ->  ['path.to.key']
    // e.g. ($) => $.table.columns[field]  ->  ['table.columns.name', 'table.columns.age']
    //   (when `field` resolves to "name" | "age")
    if (expression.type === 'ArrowFunctionExpression') {
      try {
        let body: any = expression.body
        // Handle block body with return statement
        if (body.type === 'BlockStatement' || body.type === 'FunctionBody') {
          const returnStmt = body.stmts.find((s: any) => s.type === 'ReturnStatement')
          if (returnStmt?.type === 'ReturnStatement' && returnStmt.argument) {
            body = returnStmt.argument
          } else {
            return []
          }
        }

        let current: any = body
        // Each element is an array of possible values for that position
        const parts: string[][] = []

        while (current && current.type === 'MemberExpression') {
          const prop = current.property
          if (prop.type === 'Identifier') {
            parts.unshift([prop.value])
          } else if (prop.type === 'Computed' && prop.expression && prop.expression.type === 'StringLiteral') {
            parts.unshift([prop.expression.value])
          } else if (prop.type === 'Computed' && prop.expression) {
            // Dynamic bracket: try to resolve the expression to possible string values
            const resolved = this.resolvePossibleStringValuesFromExpression(prop.expression, returnEmptyStrings)
            if (resolved.length > 0) {
              parts.unshift(resolved)
            } else {
              return []
            }
          } else {
            return []
          }
          current = current.object
        }

        if (parts.length > 0) {
          // Compute cartesian product of all parts
          let combinations: string[][] = [[]]
          for (const part of parts) {
            const newCombinations: string[][] = []
            for (const combo of combinations) {
              for (const value of part) {
                newCombinations.push([...combo, value])
              }
            }
            combinations = newCombinations
          }
          return combinations.map(combo => combo.join('.'))
        }
      } catch {
        return []
      }
    }

    if (expression.type === 'StringLiteral') {
      // Filter out empty strings as they should be treated as "no context" like i18next does
      return expression.value || returnEmptyStrings ? [expression.value] : []
    }

    if (expression.type === 'ConditionalExpression') { // This is a ternary operator
      const consequentValues = this.resolvePossibleStringValuesFromExpression(expression.consequent, returnEmptyStrings)
      const alternateValues = this.resolvePossibleStringValuesFromExpression(expression.alternate, returnEmptyStrings)
      return [...consequentValues, ...alternateValues]
    }

    if (expression.type === 'Identifier' && expression.value === 'undefined') {
      return [] // Handle the `undefined` case
    }

    if (expression.type === 'TemplateLiteral') {
      return this.resolvePossibleStringValuesFromTemplateString(expression)
    }

    // MemberExpression: try to resolve object identifier to an object map in the symbol table
    if (expression.type === 'MemberExpression') {
      try {
        const obj = this.unwrapNamespace(expression.object)
        const prop = expression.property
        const propName = prop.type === 'Identifier'
          ? prop.value
          : prop.type === 'Computed' && prop.expression?.type === 'StringLiteral'
            ? prop.expression.value
            : undefined
        // Object type held by a parameter (`props.size`), a variable (`animal.type`)
        // or returned by a call (`getAnimal().type`)
        const objMembers = this.objectMembersOf(obj)
        if (propName && objMembers?.[propName]) return objMembers[propName]
        // only handle simple identifier base + simple property (Identifier or computed StringLiteral)
        if (obj.type === 'Identifier') {
          const baseVar = this.variableTable.get(obj.value)
          const baseShared = this.sharedObjectMapTable.get(obj.value) ?? this.sharedEnumTable.get(obj.value)
          const base = baseVar ?? baseShared
          if (base && typeof base !== 'string' && !Array.isArray(base)) {
            if (propName && base[propName] !== undefined) {
              return [base[propName]]
            }

            // pattern 4:
            // `map[identifierVar]` where identifierVar resolves to a known set of keys.
            // Try to enumerate which map values are reachable.
            if (prop.type === 'Computed' && prop.expression) {
              const keyVals = this.resolvePossibleStringValuesFromExpression(prop.expression, returnEmptyStrings)
              if (keyVals.length > 0) {
                // Return only the map values for the known keys (subset access)
                return keyVals.map(k => (base as Record<string, string>)[k]).filter((v): v is string => v !== undefined)
              }
              // Cannot narrow the key at all — return all map values as a conservative fallback
              return Object.values(base) as string[]
            }
          }
          // `COLORS[i]` → one of the array's elements
          if (prop.type === 'Computed') {
            const elements = this.sharedVariableTable.get(obj.value)
            const index = prop.expression
            if (elements) return index.type === 'NumericLiteral' && elements[index.value] !== undefined ? [elements[index.value]] : elements
          }
        }
      } catch {}
    }

    // pattern 3:
    // `t(fn())` — resolve to the function's known return-value set (either
    // from an explicit annotation or inferred from the function body). Check
    // the per-file variable table first (same-file capture) and fall back to
    // the shared cross-file table populated during pre-scan.
    if (expression.type === 'CallExpression') {
      try {
        const callee = this.unwrapNamespace((expression as any).callee)
        if (callee?.type === 'Identifier') {
          const v = this.variableTable.get(callee.value)
          if (Array.isArray(v) && v.length > 0) return v
          const sv = this.sharedFunctionReturnTable.get(callee.value)
          if (sv && sv.length > 0) return sv
        }
      } catch {}
    }

    // Binary concatenation support (e.g., a + '_' + b)
    // SWC binary expr can be represented as `BinExpr` with left/right; be permissive:
    if ((expression as any).left && (expression as any).right) {
      try {
        const exprAny = expression as any
        const leftNode = exprAny.left
        const rightNode = exprAny.right

        // Detect explicit binary concatenation (plus) nodes and only then produce concatenated combos.
        const isBinaryConcat =
          // SWC older shape: BinExpr with op === '+'
          (exprAny.type === 'BinExpr' && exprAny.op === '+') ||
          // Standard AST: BinaryExpression with operator === '+'
          (exprAny.type === 'BinaryExpression' && exprAny.operator === '+') ||
          // Fallbacks
          exprAny.operator === '+' || exprAny.op === '+'

        if (isBinaryConcat) {
          const leftVals = this.resolvePossibleStringValuesFromExpression(leftNode, returnEmptyStrings)
          const rightVals = this.resolvePossibleStringValuesFromExpression(rightNode, returnEmptyStrings)
          if (leftVals.length > 0 && rightVals.length > 0) {
            const combos: string[] = []
            for (const L of leftVals) {
              for (const R of rightVals) {
                combos.push(`${L}${R}`)
              }
            }
            return combos
          }
        }

        // Handle logical nullish coalescing (a ?? b): result is either left (when not null/undefined) OR right.
        // Represent this conservatively as the union of possible left and right values.
        const isNullishCoalesce =
          // SWC may emit as BinaryExpression with operator '??'
          (exprAny.type === 'BinaryExpression' && exprAny.operator === '??') ||
          (exprAny.type === 'LogicalExpression' && exprAny.operator === '??') ||
          exprAny.operator === '??' || exprAny.op === '??'

        if (isNullishCoalesce) {
          const leftVals = this.resolvePossibleStringValuesFromExpression(leftNode, returnEmptyStrings)
          const rightVals = this.resolvePossibleStringValuesFromExpression(rightNode, returnEmptyStrings)
          if (leftVals.length > 0 || rightVals.length > 0) {
            return Array.from(new Set([...leftVals, ...rightVals]))
          }
        }
      } catch {}
    }

    if (expression.type === 'NumericLiteral' || expression.type === 'BooleanLiteral') {
      return [`${expression.value}`] // Handle literals like 5 or true
    }

    // Support building translation keys for
    // `variable satisfies 'coaching' | 'therapy'`
    if (expression.type === 'TsSatisfiesExpression' || expression.type === 'TsAsExpression') {
      const fromType = this.resolvePossibleStringValuesFromType(expression.typeAnnotation, returnEmptyStrings)
      // `'key' as never`, `as any`, `as string`: the type names no values, the expression does
      return fromType.length > 0 ? fromType : this.resolvePossibleStringValuesFromExpression(expression.expression, returnEmptyStrings)
    }

    // `expr as const` — delegate to the underlying expression (the type annotation is
    // just `const`, which carries no union information, so we want the value side).
    if (expression.type === 'TsConstAssertion') {
      return this.resolvePossibleStringValuesFromExpression(expression.expression, returnEmptyStrings)
    }

    // Identifier resolution via captured per-file variable table only
    if (expression.type === 'Identifier') {
      // Check temporary (callback param) overrides first
      const tmp = this.temporaryVariables.get(expression.value)
      if (tmp) return tmp
      const v = this.variableTable.get(expression.value)
      if (!v) {
        // Fall back to shared cross-file array table
        const sv = this.sharedVariableTable.get(expression.value)
        if (sv) return sv
        return []
      }
      if (Array.isArray(v)) return v
      // object map - cannot be used directly as key, so return empty
      return []
    }

    // We can't statically determine the value of other expressions (e.g., variables, function calls)
    return []
  }

  private resolvePossibleStringValuesFromType (type: TsType, returnEmptyStrings = false): string[] {
    // Unwrap TsParenthesizedType — SWC explicitly emits these for grouped types like
    // `(typeof X)[number]` where `(typeof X)` becomes TsParenthesizedType { typeAnnotation: TsTypeQuery }
    if ((type as any).type === 'TsParenthesizedType') {
      return this.resolvePossibleStringValuesFromType((type as any).typeAnnotation, returnEmptyStrings)
    }

    if (type.type === 'TsUnionType') {
      return type.types.flatMap((t) => this.resolvePossibleStringValuesFromType(t, returnEmptyStrings))
    }

    if (type.type === 'TsLiteralType') {
      if (type.literal.type === 'StringLiteral') {
        // Filter out empty strings as they should be treated as "no context" like i18next does
        return type.literal.value || returnEmptyStrings ? [type.literal.value] : []
      }

      if (type.literal.type === 'TemplateLiteral') {
        return this.resolvePossibleStringValuesFromTemplateLiteralType(type.literal)
      }

      if (type.literal.type === 'NumericLiteral' || type.literal.type === 'BooleanLiteral') {
        return [`${type.literal.value}`] // Handle literals like 5 or true
      }
    }

    // `Color[]` / `readonly Color[]` / `Array<Color>` hold the element's values, the
    // same way an as-const array constant does, so `colors.map(c => …)` and
    // `for (const c of colors)` bind the element.
    if (type.type === 'TsArrayType') {
      return this.resolvePossibleStringValuesFromType(type.elemType, returnEmptyStrings)
    }
    if ((type as any).type === 'TsTypeOperator' && (type as any).op === 'readonly') {
      return this.resolvePossibleStringValuesFromType((type as any).typeAnnotation, returnEmptyStrings)
    }
    if (type.type === 'TsTypeReference' && (type as any).typeName?.type === 'Identifier' &&
      ['Array', 'ReadonlyArray'].includes((type as any).typeName.value)) {
      const arg = (type as any).typeParams?.params?.[0]
      return arg ? this.resolvePossibleStringValuesFromType(arg, returnEmptyStrings) : []
    }

    // pattern 2:
    // Resolve a named type alias reference: `declare const x: ChangeType`
    // where `type ChangeType = 'all' | 'next' | 'this'` was captured earlier.
    // Also handles `declare const d: SomeEnum` where SomeEnum is a TS enum with string values.
    if (type.type === 'TsTypeReference') {
      const typeName = this.typeRefName(type)
      if (typeName) {
        // Inside a generic type: the parameter's argument, default or constraint
        const bound = this.typeParamBindings.get(typeName)
        if (bound) return bound.values

        // `WithNone<'a' | 'b'>` with `type WithNone<T extends string> = T | 'none'`: the
        // argument's values, not the constraint's the alias was captured with (#377)
        const args = (type as any).typeParams?.params
        const instance = args?.length
          ? this.instantiate(typeName, args, body => this.resolvePossibleStringValuesFromType(body, returnEmptyStrings))
          : undefined
        if (instance === null) return []
        if (instance?.length) return [...new Set(instance)]

        // 1. Check type alias table first (exact match for string-literal unions)
        const aliasVals = this.sharedTypeAliasTable.get(typeName)
        if (aliasVals && aliasVals.length > 0) return aliasVals

        // 2. Fall back to enum: `declare const d: Direction` where Direction is a string enum.
        //    sharedEnumTable maps enum-name → { MemberName: value }.
        //    A variable typed as the enum can take any of the enum's string values.
        const enumMap = this.sharedEnumTable.get(typeName)
        if (enumMap) {
          const enumVals = Object.values(enumMap) as string[]
          if (enumVals.length > 0) return enumVals
        }
      }
    }

    // `(typeof ACCESS_OPTIONS)[number]` — resolve through the shared array variable table.
    // SWC emits: TsIndexedAccessType {
    //   objectType: TsParenthesizedType { typeAnnotation: TsTypeQuery { exprName: Identifier } }
    //   indexType: TsKeywordType
    // }
    // The parens around `typeof X` produce a TsParenthesizedType wrapper that we must unwrap.
    if (type.type === 'TsIndexedAccessType') {
      try {
        let objType = (type as any).objectType
        // Unwrap TsParenthesizedType wrapper (SWC preserves explicit parens in type positions)
        while (objType?.type === 'TsParenthesizedType') {
          objType = objType.typeAnnotation
        }
        if (objType?.type === 'TsTypeQuery' || objType?.type === 'TSTypeQuery') {
          // SWC: TsTypeQuery.exprName is TsEntityName (Identifier | TsQualifiedName)
          const exprName = objType.exprName ?? objType.expr ?? objType.entityName
          // access .value (Identifier) or fall back to .name for alternate SWC builds
          const varName: string | undefined = this.typeQueryName(exprName)
          if (varName) {
            const vals = this.getVariableValues(varName)
            if (vals && vals.length > 0) return vals
            // `(typeof COLOR)[keyof typeof COLOR]` → the as-const object's (or enum's) values
            const map = this.getObjectMap(varName)
            if (map) {
              const keys = this.resolvePossibleStringValuesFromType((type as any).indexType)
              const picked = keys.map(k => map[k]).filter((v): v is string => v !== undefined)
              return picked.length > 0 ? picked : Object.values(map)
            }
          }
        }
        // `DeepObject['Bar']['status']` → that member's values
        const target = this.indexedAccessTarget(type)
        if (target) return this.inModule(target.module, () => this.resolvePossibleStringValuesFromType(target.node, returnEmptyStrings))
        const key = indexedKey(type)
        const vals = key === undefined ? undefined : this.resolveTypeMembers((type as any).objectType)?.[key]
        if (vals) return vals
      } catch {}
    }

    // `keyof typeof MAP` — resolve to the keys of a known as-const object map.
    // SWC emits: TsTypeOperator {
    //   operator: 'keyof',
    //   typeAnnotation: TsTypeQuery { exprName: Identifier }
    // }
    // This is the type of a variable that iterates over map keys:
    //   declare const k: keyof typeof LABELS; t(LABELS[k])
    //   Object.keys(MAP).forEach(k => t(MAP[k]))
    if ((type as any).type === 'TsTypeOperator') {
      try {
        const op = (type as any).op
        if (op === 'keyof') {
          let inner = (type as any).typeAnnotation
          while (inner?.type === 'TsParenthesizedType') inner = inner.typeAnnotation
          if (inner?.type === 'TsTypeQuery' || inner?.type === 'TSTypeQuery') {
            const exprName = inner.exprName ?? inner.expr ?? inner.entityName
            const varName: string | undefined = this.typeQueryName(exprName)
            if (varName) {
              const keys = this.getObjectKeys(varName)
              if (keys) return keys
            }
          }
        }
      } catch {}
    }

    // We can't statically determine the value of other expressions (e.g., variables, function calls)
    return []
  }

  /**
   * Resolves a template literal string to one or more possible strings that can be
   * determined statically from the AST.
   *
   * @param templateString - The SWC AST template literal string to resolve
   * @returns An array of possible string values that the template may produce.
   */
  private resolvePossibleStringValuesFromTemplateString (templateString: TemplateLiteral): string[] {
    // If there are no expressions, we can just return the cooked value
    if (templateString.quasis.length === 1 && templateString.expressions.length === 0) {
      // Ex. `translation.key.no.substitution`
      return [templateString.quasis[0].cooked || '']
    }

    // Ex. `translation.key.with.expression.${x ? 'title' : 'description'}`
    const [firstQuasis, ...tails] = templateString.quasis

    const stringValues = templateString.expressions.reduce(
      (heads, expression, i) => {
        return heads.flatMap((head) => {
          const tail = tails[i]?.cooked ?? ''
          return this.resolvePossibleStringValuesFromExpression(expression, true).map(
            (expressionValue) => `${head}${expressionValue}${tail}`
          )
        })
      },
      [firstQuasis.cooked ?? '']
    )

    return stringValues
  }

  /**
   * Resolves a template literal type to one or more possible strings that can be
   * determined statically from the AST.
   *
   * @param templateLiteralType - The SWC AST template literal type to resolve
   * @returns An array of possible string values that the template may produce.
   */
  private resolvePossibleStringValuesFromTemplateLiteralType (templateLiteralType: TsTemplateLiteralType): string[] {
    // If there are no types, we can just return the cooked value
    if (templateLiteralType.quasis.length === 1 && templateLiteralType.types.length === 0) {
      // Ex. `translation.key.no.substitution`
      return [templateLiteralType.quasis[0].cooked || '']
    }

    // Ex. `translation.key.with.expression.${'title' | 'description'}`
    const [firstQuasis, ...tails] = templateLiteralType.quasis

    const stringValues = templateLiteralType.types.reduce(
      (heads, type, i) => {
        return heads.flatMap((head) => {
          const tail = tails[i]?.cooked ?? ''
          return this.resolvePossibleStringValuesFromType(type, true).map(
            (expressionValue) => `${head}${expressionValue}${tail}`
          )
        })
      },
      [firstQuasis.cooked ?? '']
    )

    return stringValues
  }
}
