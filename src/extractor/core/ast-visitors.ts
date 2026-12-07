import type { Module, Node } from '@swc/core'
import type { PluginContext, I18nextToolkitConfig, Logger, ASTVisitorHooks, ScopeInfo, ExtractedKey } from '../../types.js'
import { ScopeManager } from '../parsers/scope-manager.js'
import { ExpressionResolver } from '../parsers/expression-resolver.js'
import { CallExpressionHandler } from '../parsers/call-expression-handler.js'
import { JSXHandler } from '../parsers/jsx-handler.js'
import { returnExpressions, unwrapParens } from '../parsers/ast-utils.js'

/**
 * Array iteration methods whose callback we can bind, mapped to the position of
 * the *element* parameter: `map(el, i)` → 0, `reduce((acc, el) => …)` → 1.
 */
const ITERATION_METHODS = {
  map: 0,
  forEach: 0,
  flatMap: 0,
  filter: 0,
  find: 0,
  some: 0,
  every: 0,
  reduce: 1,
  reduceRight: 1,
} as const

// `FC<Props>` / `React.FC<Props>` / `FunctionComponent<Props>` → `Props`
const COMPONENT_TYPES = new Set(['FC', 'FunctionComponent', 'VFC', 'VoidFunctionComponent'])
function componentPropsType (type: any): any {
  if (type?.type !== 'TsTypeReference') return undefined
  const name = type.typeName?.type === 'TsQualifiedName' ? type.typeName.right?.value : type.typeName?.value
  return COMPONENT_TYPES.has(name) ? type.typeParams?.params?.[0] : undefined
}

// The functions an object literal can hold as members
const CALLBACK_TYPES = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'MethodProperty'])

// `Col[]` / `readonly Col[]` / `Array<Col>` / `ReadonlyArray<Col>` → `Col`
function arrayElementType (type: any): any {
  if (type?.type === 'TsArrayType') return type.elemType
  if (type?.type === 'TsTypeOperator' && type.op === 'readonly') return arrayElementType(type.typeAnnotation)
  const name = type?.type === 'TsTypeReference' ? type.typeName?.value : undefined
  return name === 'Array' || name === 'ReadonlyArray' ? type.typeParams?.params?.[0] : undefined
}

// `memo(fn)` / `forwardRef(fn)` → `fn`, and which type argument types its props:
// `memo<Props>` → 0, `forwardRef<Ref, Props>` → 1
const PROPS_TYPE_ARG: Record<string, number> = { memo: 0, forwardRef: 1 }
function reactWrapper (node: any): { fn: any, propsTypeIndex: number } | undefined {
  if (node?.type !== 'CallExpression') return undefined
  const name = node.callee?.type === 'MemberExpression' ? node.callee.property?.value : node.callee?.value
  const propsTypeIndex = PROPS_TYPE_ARG[name]
  return propsTypeIndex === undefined ? undefined : { fn: unwrapParens(node.arguments?.[0]?.expression), propsTypeIndex }
}

const FUNCTION_TYPES = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'])
const CLASS_TYPES = new Set(['ClassDeclaration', 'ClassExpression'])

// `useMemo<T>(() => value, deps)`, `React.useMemo<T>(…)`, `useState<T>(() => value)` and
// `useState<T>(value)`: the function returns a value of that type, and `useState` may also take
// the value itself, so the value is typed by it like an annotated one, as in
// `useMemo<MRT_ColumnDef<Animal>[]>(() => [{ accessorFn: (row) => … }], [])` (#381). Without a
// type argument, the type of the variable `useMemo` is assigned to does the same (`declared`);
// not for `useState`, which returns a `[value, setValue]` pair.
const FACTORY_HOOKS = new Set(['useMemo', 'useState'])
function hookValues (node: any, declared?: any): { type: any, values: any[] } | undefined {
  const name = node?.callee?.type === 'MemberExpression' ? node.callee.property?.value : node?.callee?.value
  const type = FACTORY_HOOKS.has(name) ? (node.typeArguments?.params?.[0] ?? (name === 'useMemo' ? declared : undefined)) : undefined
  const arg = type && unwrapParens(node.arguments?.[0]?.expression)
  if (arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression') return { type, values: returnExpressions(arg) }
  return arg && name === 'useState' ? { type, values: [arg] } : undefined
}

// The value of a JSX attribute: `ns="a"` → the string, `ns={['a', 'b']}` → the expression
function jsxAttributeValue (element: any, name: string): any {
  const attr = element.opening?.attributes?.find((a: any) => a.type === 'JSXAttribute' && a.name?.value === name)
  return attr?.value?.type === 'JSXExpressionContainer' ? attr.value.expression : attr?.value
}

/**
 * AST visitor class that traverses JavaScript/TypeScript syntax trees to extract translation keys.
 *
 * This class implements a manual recursive walker that:
 * - Maintains scope information for tracking useTranslation and getFixedT calls
 * - Extracts keys from t() function calls with various argument patterns
 * - Handles JSX Trans components with complex children serialization
 * - Supports both string literals and selector API for type-safe keys
 * - Processes pluralization and context variants
 * - Manages namespace resolution from multiple sources
 *
 * The visitor respects configuration options for separators, function names,
 * component names, and other extraction settings.
 *
 * @example
 * ```typescript
 * const visitors = new ASTVisitors(config, pluginContext, logger)
 * visitors.visit(parsedAST)
 *
 * // The pluginContext will now contain all extracted keys
 * ```
 */
export class ASTVisitors {
  private readonly pluginContext: PluginContext
  private readonly config: Omit<I18nextToolkitConfig, 'plugins'>
  private readonly logger: Logger
  private hooks: ASTVisitorHooks

  public get objectKeys () {
    return this.callExpressionHandler.objectKeys
  }

  // Key patterns of commented template literals, `// t(`QUARTER.${q}`)` → `QUARTER.*`
  public readonly keepPatterns: ExtractedKey[] = []

  public readonly scopeManager: ScopeManager
  private readonly expressionResolver: ExpressionResolver
  private readonly callExpressionHandler: CallExpressionHandler
  private readonly jsxHandler: JSXHandler
  private currentFile: string = ''
  private currentCode: string = ''
  // `const C: React.FC<Props> = (props) => …` → the function → `Props`
  private readonly componentPropsTypes = new WeakMap<any, any>()
  // `const col: ColumnDef<Animal> = { accessorFn: (row) => … }` → the function → its parameter types
  private readonly contextualParamTypes = new WeakMap<any, any[]>()
  // The function `<Translation ns="a">{(t) => …}</Translation>` renders → `t` is bound to `a`;
  // the component in `withTranslation('a')(Component)` → its `t` prop is bound to `a`.
  // `ns` and `keyPrefix` are read when the function is walked, like `useTranslation`'s arguments.
  private readonly passedTScopes = new WeakMap<any, { ns: any, keyPrefix: any, via: 't' | 'props' }>()
  // The local names of react-i18next's `withTranslation` and `Translation` in the current file
  private withTranslationNames = new Set<string>()
  private translationNames = new Set<string>()

  /**
   * Creates a new AST visitor instance.
   *
   * @param config - Toolkit configuration with extraction settings
   * @param pluginContext - Context for adding discovered translation keys
   * @param logger - Logger for warnings and debug information
   */
  constructor (
    config: Omit<I18nextToolkitConfig, 'plugins'>,
    pluginContext: PluginContext,
    logger: Logger,
    hooks?: ASTVisitorHooks,
    expressionResolver?: ExpressionResolver
  ) {
    this.pluginContext = pluginContext
    this.config = config
    this.logger = logger
    this.hooks = {
      onBeforeVisitNode: hooks?.onBeforeVisitNode,
      onAfterVisitNode: hooks?.onAfterVisitNode,
      resolvePossibleKeyStringValues: hooks?.resolvePossibleKeyStringValues,
      resolvePossibleContextStringValues: hooks?.resolvePossibleContextStringValues
    }

    this.scopeManager = new ScopeManager(config)
    // `useTranslation(ns)` where `ns` is a param typed `'a' | 'b'` → first member
    // (same rule as `TFunction<'a' | 'b'>`).
    this.scopeManager.identifierFallback = (name) => this.expressionResolver.getVariableValues(name)?.[0]
    this.scopeManager.isParameter = (name) => this.expressionResolver.isParameter(name)
    // use shared resolver when provided so captured enums/objects are visible across files
    this.expressionResolver = expressionResolver ?? new ExpressionResolver(this.hooks)
    // `useTranslation(NS)` reads the `NS` of the module it is imported from, like the resolver's tables (#327)
    this.scopeManager.sharedConstants = this.expressionResolver.valueTable()
    this.scopeManager.sharedConstantObjects = this.expressionResolver.valueTable()
    this.callExpressionHandler = new CallExpressionHandler(
      config,
      pluginContext,
      logger,
      this.expressionResolver,
      () => this.getCurrentFile(),
      () => this.getCurrentCode(),
      (name: string) => this.scopeManager.resolveSimpleStringIdentifier(name)
    )
    this.jsxHandler = new JSXHandler(
      config,
      pluginContext,
      this.expressionResolver,
      () => this.getCurrentFile(),
      () => this.getCurrentCode()
    )
  }

  /**
   * Lightweight pre-scan pass: populates the shared constant / type-alias / array tables
   * (`sharedConstants` in ScopeManager; `sharedVariableTable` and `sharedTypeAliasTable`
   * in ExpressionResolver) WITHOUT performing any key extraction.
   *
   * Callers should invoke this for ALL source files before calling `visit()` for any file,
   * so that cross-file identifier references — e.g. `useTranslation(NS_CALENDAR)` where
   * `NS_CALENDAR` is exported from a separate constants file — are already resolved when
   * the hook call is encountered during the extraction pass.
   *
   * The per-file tables (variableTable, typeAliasTable) are reset on each call so that
   * local bindings from one file do not bleed into another; the shared tables accumulate
   * across all calls and are intentionally NOT cleared here.
   */
  public preScanForConstants (node: Module): void {
    this.expressionResolver.resetFileSymbols()
    this.expressionResolver.recording = true
    try {
      this._walkForConstants(node)
    } finally {
      this.expressionResolver.recording = false
    }
  }

  /**
   * Recursive walker used exclusively by `preScanForConstants`.
   * Dispatches only to constant-capturing handlers; never extracts translation keys.
   */
  private _walkForConstants (node: any): void {
    if (!node || typeof node !== 'object') return
    // Like `walk`: a function's parameters hide the values declared under their names
    const leaveParameters = Array.isArray(node.params) ? this.expressionResolver.enterParameters(node) : undefined

    switch (node.type) {
      case 'VariableDeclarator':
        // String constants  → ScopeManager.sharedConstants
        // as-const arrays/objects → ExpressionResolver.sharedVariableTable
        this.scopeManager.handleVariableDeclarator(node)
        this.expressionResolver.captureVariableDeclarator(node)
        break
      case 'TSEnumDeclaration':
      case 'TsEnumDeclaration':
      case 'TsEnumDecl':
        // Enums → ExpressionResolver.sharedEnumTable. Needed in pre-scan so
        // that function bodies referencing enum members (e.g. `return
        // OrganizationType.ROUTING`) can be resolved by the body-inference
        // branch of captureFunctionDeclaration when we hit the function later
        // in the same file.
        this.expressionResolver.captureEnumDeclaration(node)
        break
      case 'TsTypeAliasDeclaration':
      case 'TSTypeAliasDeclaration':
      case 'TsTypeAliasDecl':
        // Type aliases → ExpressionResolver.sharedTypeAliasTable
        this.expressionResolver.captureTypeAliasDeclaration(node)
        break
      case 'TsInterfaceDeclaration':
      case 'TSInterfaceDeclaration':
      case 'TsInterfaceDecl':
        // Interfaces → ExpressionResolver.objectTypeTable, so params typed by
        // them (`{ size }: IProps`) resolve to their string-literal unions.
        this.expressionResolver.captureInterfaceDeclaration(node)
        break
      case 'FunctionDeclaration':
      case 'FnDecl':
        // Return-type annotations or inferred return values for t(fn()) patterns
        this.expressionResolver.captureFunctionDeclaration(node)
        break
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        // `import { X as Y }` → ExpressionResolver.sharedImportAliases, resolved
        // once the pre-scan has seen every file; `import * as Types` / `export * as Types`
        // → namespace names; `export * from` / `export { X } from` → barrels.
        this.expressionResolver.captureImportDeclaration(node)
        break
    }

    for (const key in node) {
      if (key === 'span') continue
      const child = node[key]
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item === 'object') this._walkForConstants(item)
        }
      } else if (child && typeof child === 'object') {
        this._walkForConstants(child)
      }
    }
    leaveParameters?.()
  }

  /**
   * Main entry point for AST traversal.
   * Creates a root scope and begins the recursive walk through the syntax tree.
   *
   * @param node - The root module node to traverse
   */
  public visit (node: Module): void {
    // Reset any per-file scope state to avoid leaking scopes between files.
    this.scopeManager.reset()
    // Reset per-file captured variables in the expression resolver so variables from other files don't leak.
    this.expressionResolver.resetFileSymbols()
    this.scopeManager.enterScope() // Create the root scope for the file
    this.jsxHandler.setReactI18nextImports(node.body ?? [])
    this.collectWithTranslationComponents(node.body ?? [])
    this.walk(node)
    this.scopeManager.exitScope()  // Clean up the root scope
  }

  /**
   * Recursively walks through AST nodes, handling scoping and visiting logic.
   *
   * This is the core traversal method that:
   * 1. Manages function scopes (enter/exit)
   * 2. Dispatches to specific handlers based on node type
   * 3. Recursively processes child nodes
   * 4. Maintains proper scope cleanup
   *
   * @param node - The current AST node to process
   *
   * @private
   */
  private walk (node: Node | any): void {
    if (!node) return

    let isNewScope = false
    let isNewClassScope = false
    let paramTemporaries: string[] | undefined
    let paramDefaults: string[] | undefined
    let paramObjectTemporaries: string[] | undefined
    let paramArrayTemporaries: string[] | undefined
    let paramUnbinds: Array<() => void> | undefined

    // ENTER CLASS SCOPE for class declarations / expressions and pre-register
    // class field initializers so that later `this.<field>` references inside
    // method bodies can inherit the namespace/keyPrefix from the field.
    if (
      node.type === 'ClassDeclaration' ||
      node.type === 'ClassExpression' ||
      node.type === 'ClassDecl' ||
      node.type === 'ClassExpr'
    ) {
      this.scopeManager.enterClassScope()
      isNewClassScope = true

      // `withTranslation('ns')(class extends Component { … this.props.t('key') … })`
      const passedT = this.passedTScope(node)
      if (passedT) {
        this.scopeManager.enterScope()
        isNewScope = true
        this.scopeManager.setVarInScope('this.props.t', passedT.scope)
      }

      const classBody: any[] = Array.isArray(node.body) ? node.body : (node.body?.body ?? [])
      for (const member of classBody) {
        if (!member || typeof member !== 'object') continue
        if (
          member.type === 'ClassProperty' ||
          member.type === 'PrivateProperty' ||
          member.type === 'PropertyDefinition' ||
          member.type === 'ClassPrivateProperty'
        ) {
          let fieldName: string | undefined
          const key = member.key
          if (key?.type === 'Identifier') fieldName = key.value ?? key.name
          else if (key?.type === 'PrivateName') fieldName = '#' + (key.value ?? key.name ?? key.id?.value ?? key.id?.name)
          if (!fieldName) continue
          this.scopeManager.registerClassField(fieldName, member.value)
        }
      }
    }
    // Any function, also a method or constructor: its parameters hide the values declared
    // under their names while its body is walked (#316)
    const leaveParameters = Array.isArray(node.params) ? this.expressionResolver.enterParameters(node) : undefined

    // ENTER SCOPE for functions
    // Accept many SWC/TS AST variants for function-like nodes (declarations, expressions, arrow functions)
    if (
      node.type === 'Function' ||
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionDecl' ||
      node.type === 'FnDecl' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'FunctionExpression' ||
      node.type === 'MethodDefinition' ||
      node.type === 'ClassMethod' ||
      node.type === 'ObjectMethod' ||
      node.type === 'MethodProperty'
    ) {
      this.scopeManager.enterScope()
      isNewScope = true

      // `<Ns extends 'a' | 'b'>(t: TFunction<Ns>)` → constraint lookup for type params
      const typeParamConstraints: Record<string, any> = {}
      for (const tp of (node.typeParameters?.parameters ?? node.typeParameters?.params ?? [])) {
        const name = tp?.name?.value ?? tp?.name?.name
        if (name && tp.constraint) typeParamConstraints[name] = tp.constraint
      }

      const params = (node.params && Array.isArray(node.params)) ? node.params : (node.params || [])
      const contextualTypes = this.contextualParamTypes.get(node)
      for (const p of params) {
        // handle common param shapes: Identifier, AssignmentPattern (default), RestElement ignored
        let ident: any
        if (!p) continue
        // The props of `const C: React.FC<Props> = (props) => …` are typed by `Props`, the
        // `row` of `accessorFn: (row) => …` in a `ColumnDef<Animal>` by `Animal`
        const inheritedType = (p === params[0] ? this.componentPropsTypes.get(node) : undefined) ?? contextualTypes?.[params.indexOf(p)]
        const passedT = p === params[0] ? this.passedTScope(node) : undefined

        // Destructured object param: `function f({ size }: IProps)`.
        // Bind each destructured local name to its interface member's values.
        const pat = p.pat ?? p.pattern ?? p
        if (pat.type === 'ObjectPattern') {
          const patType = pat.typeAnnotation?.typeAnnotation ?? pat.typeAnnotation ?? inheritedType
          const members = this.expressionResolver.resolveTypeMembers(patType)
          for (const prop of (pat.properties ?? [])) {
            // `{ size }` / `{ size = 'all' }` → AssignmentPatternProperty (local name is the key)
            // `{ size: s }` / `{ size: s = 'all' }` → KeyValuePatternProperty
            const memberName = prop?.key?.value
            let localNode = prop?.type === 'KeyValuePatternProperty' ? prop.value : prop?.key
            if (localNode?.type === 'AssignmentPattern') localNode = localNode.left
            const localName = localNode?.type === 'Identifier' ? localNode.value : undefined
            if (!memberName || !localName) continue
            // `({ ns = 'x' })` → `useTranslation(ns)` resolves to the default
            const defaultNode = prop?.type === 'AssignmentPatternProperty'
              ? prop.value
              : (prop?.value?.type === 'AssignmentPattern' ? prop.value.right : undefined)
            if (defaultNode?.type === 'StringLiteral') {
              this.scopeManager.setParamDefault(localName, defaultNode.value)
              if (!paramDefaults) paramDefaults = []
              paramDefaults.push(localName)
            }
            // `({ t }: { t: TFunction<'ns'> })` → bind `t` to that namespace
            this.bindTFunctionParam(localName, this.getMemberTypeNode(patType, memberName), typeParamConstraints)
            // `withTranslation('ns')(({ t }) => …)`
            if (passedT?.via === 'props' && memberName === 't') this.scopeManager.setVarInScope(localName, passedT.scope)
          }
          // `({ size }: IProps)`, `({ Bar }: DeepObject)` → `Bar.status`, `({ Bar: { status } }: DeepObject)`
          const unbind = this.expressionResolver.bindPattern(pat, members)
          if (unbind) (paramUnbinds ??= []).push(unbind)
          continue
        }

        // direct identifier (arrow fn params etc)
        if (p.type === 'Identifier') ident = p
        // default params: (x = ...) -> AssignmentPattern.left
        else if (p.type === 'AssignmentPattern' && p.left && p.left.type === 'Identifier') ident = p.left
        // rest: (...args)
        else if (p.type === 'RestElement' && p.argument && p.argument.type === 'Identifier') ident = p.argument
        // SWC/TS often wrap params: { pat: Identifier } or { pattern: Identifier } or FnParam/Param
        else if ((p.type === 'Param' || p.type === 'FnParam' || p.type === 'Arg') && p.pat && p.pat.type === 'Identifier') ident = p.pat
        else if ((p.type === 'Param' || p.type === 'FnParam' || p.type === 'Arg') && p.pattern && p.pattern.type === 'Identifier') ident = p.pattern
        else if (p.pat && p.pat.type === 'Identifier') ident = p.pat
        // function f(ns = 'x') → Param { pat: AssignmentPattern }
        else if (p.pat?.type === 'AssignmentPattern' && p.pat.left?.type === 'Identifier') ident = p.pat.left
        else if (p.pattern && p.pattern.type === 'Identifier') ident = p.pattern
        // some parsers expose .param or .left.param shapes
        else if ((p.left && p.left.param && p.left.param.type === 'Identifier')) ident = p.left.param
        else if ((p.param && p.param.type === 'Identifier')) ident = p.param

        if (!ident) continue
        const paramKey = (ident.value ?? ident.name) as string | undefined
        if (!paramKey) continue

        // `(ns = 'x') =>` → `useTranslation(ns)` resolves to the default
        const assign = p.type === 'AssignmentPattern' ? p : (p.pat?.type === 'AssignmentPattern' ? p.pat : undefined)
        if (assign?.right?.type === 'StringLiteral') {
          this.scopeManager.setParamDefault(paramKey, assign.right.value)
          if (!paramDefaults) paramDefaults = []
          paramDefaults.push(paramKey)
        }

        // Try to locate TypeScript type node carried on the identifier.
        const rawTypeAnn: any = (ident.typeAnnotation ?? p.typeAnnotation ?? (p.left && p.left.typeAnnotation) ?? inheritedType) as any
        let typeAnn: any | undefined
        if (rawTypeAnn) {
          // SWC may wrap the actual TS type in a wrapper like TsTypeAnn / TsTypeAnnotation
          if (rawTypeAnn.type === 'TsTypeAnn' || rawTypeAnn.type === 'TsTypeAnnotation') {
            typeAnn = rawTypeAnn.typeAnnotation ?? rawTypeAnn
          } else {
            typeAnn = rawTypeAnn
          }
        } else {
          typeAnn = undefined
        }

        this.bindTFunctionParam(paramKey, typeAnn, typeParamConstraints)
        // `<Translation ns="ns">{(t) => …}</Translation>` → `t`, `withTranslation('ns')((props) => …)` → `props.t`
        if (passedT) this.scopeManager.setVarInScope(passedT.via === 't' ? paramKey : `${paramKey}.t`, passedT.scope)
        // `props: { t: TFunction<'ns'> }` → bind `props.t` so `props.t('key')` resolves
        for (const { name, typeNode } of this.getObjectTypeMembers(typeAnn)) {
          this.bindTFunctionParam(`${paramKey}.${name}`, typeNode, typeParamConstraints)
        }

        // Capture parameter type annotations as temporary variables in the
        // expression resolver so that dynamic bracket expressions like
        // `t(($) => $.table.columns[field])` can resolve `field` to its
        // possible string values (e.g. "name" | "age").
        if (typeAnn) {
          const paramVals = this.expressionResolver.resolveTypeToStringValues(typeAnn)
          if (paramVals.length > 0) {
            this.expressionResolver.setTemporaryVariable(paramKey, paramVals)
            if (!paramTemporaries) paramTemporaries = []
            paramTemporaries.push(paramKey)
          } else {
            // Object-shaped param (`props: IProps`) so `props.size` resolves.
            const members = this.expressionResolver.resolveTypeMembers(typeAnn)
            if (members) {
              this.expressionResolver.setTemporaryObjectVariable(paramKey, members)
              if (!paramObjectTemporaries) paramObjectTemporaries = []
              paramObjectTemporaries.push(paramKey)
            } else {
              // Array-of-object param (`items: IProps[]`) so the callback
              // parameter of `items.map(...)` can be bound to the element type.
              const elementMembers = this.expressionResolver.resolveArrayElementMembers(typeAnn)
              if (elementMembers) {
                this.expressionResolver.setArrayElementMembers(paramKey, elementMembers)
                if (!paramArrayTemporaries) paramArrayTemporaries = []
                paramArrayTemporaries.push(paramKey)
              }
            }
          }
        }
      }
    }

    this.hooks.onBeforeVisitNode?.(node)

    // --- VISIT LOGIC ---
    // Handle specific node types
    switch (node.type) {
      case 'VariableDeclarator': {
        this.scopeManager.handleVariableDeclarator(node)
        // Capture simple variable initializers so the expressionResolver can
        // resolve identifiers / member expressions that reference them.
        this.expressionResolver.captureVariableDeclarator(node)
        // `const C: React.FC<Props> = (props) => …` / `= memo((props) => …)`
        const propsType = componentPropsType(node.id?.typeAnnotation?.typeAnnotation)
        const init = unwrapParens(node.init)
        if (propsType && init) this.componentPropsTypes.set(reactWrapper(init)?.fn ?? init, propsType)
        this.bindContextualCallbacks(node.id?.typeAnnotation?.typeAnnotation, init)
        // `const cols: ColumnDef<Animal>[] = useMemo(() => [...], [])`: TypeScript takes the hook's
        // type argument from the variable's type
        const declaredHook = init?.type === 'CallExpression' && !init.typeArguments ? hookValues(init, node.id?.typeAnnotation?.typeAnnotation) : undefined
        for (const value of declaredHook?.values ?? []) this.bindContextualCallbacks(declaredHook!.type, value)
        this.bindDestructuredT(node.id, init)
        break
      }
      // `{ accessorFn: (row) => … } satisfies ColumnDef<Animal>`, `as` and `<ColumnDef<Animal>>{ … }`
      case 'TsSatisfiesExpression':
      case 'TsAsExpression':
      case 'TsTypeAssertion':
        this.bindContextualCallbacks(node.typeAnnotation, node.expression)
        break
      case 'TSEnumDeclaration':
      case 'TsEnumDeclaration':
      case 'TsEnumDecl':
        // capture enums into resolver symbol table
        this.expressionResolver.captureEnumDeclaration(node)
        break
      // pattern 2: capture type aliases so `declare const x: Alias` can be resolved
      case 'TsTypeAliasDeclaration':
      case 'TSTypeAliasDeclaration':
      case 'TsTypeAliasDecl':
        this.expressionResolver.captureTypeAliasDeclaration(node)
        break
      case 'TsInterfaceDeclaration':
      case 'TSInterfaceDeclaration':
      case 'TsInterfaceDecl':
        this.expressionResolver.captureInterfaceDeclaration(node)
        break
      // pattern 3: capture function return types so `t(fn())` can be resolved
      case 'FunctionDeclaration':
      case 'FnDecl':
        this.expressionResolver.captureFunctionDeclaration(node)
        break
      case 'CallExpression': {
        this.callExpressionHandler.handleCallExpression(node, this.scopeManager.getVarFromScope.bind(this.scopeManager))
        // `forwardRef<Ref, Props>((props, ref) => …)` / `memo<Props>((props) => …)`
        const wrapper = reactWrapper(node)
        const propsType = wrapper && node.typeArguments?.params?.[wrapper.propsTypeIndex]
        if (propsType && wrapper.fn) this.componentPropsTypes.set(wrapper.fn, propsType)
        // `useMemo<ColumnDef<Animal>[]>(() => [{ accessorFn: (row) => … }], [])`
        const hook = hookValues(node)
        for (const value of hook?.values ?? []) this.bindContextualCallbacks(hook!.type, value)
        break
      }
      case 'NewExpression':
        // Handle NewExpression similarly to CallExpression (e.g., new TranslatedError(...))
        // NewExpression has the same structure: callee and arguments
        this.callExpressionHandler.handleCallExpression(
          {
            ...node,
            arguments: node.arguments || []
          },
          this.scopeManager.getVarFromScope.bind(this.scopeManager)
        )
        break
      case 'JSXElement':
        this.bindTranslationRenderProp(node)
        this.jsxHandler.handleJSXElement(node, this.scopeManager.getVarFromScope.bind(this.scopeManager))
        break
    }

    this.hooks.onAfterVisitNode?.(node)

    // --- END VISIT LOGIC ---

    // Detect array iteration calls (.map / .forEach / .flatMap etc.) on a known
    // as-const array so the callback parameter is bound to the array values while
    // the callback body is walked.  We inject the binding BEFORE generic recursion
    // and remove it AFTER, so the whole subtree sees the correct value.
    let arrayCallbackCleanup: (() => void) | undefined
    if (node.type === 'CallExpression') {
      const info = this.tryGetArrayIterationCallbackInfo(node)
      if (info) {
        this.expressionResolver.setTemporaryVariable(info.paramName, info.values)
        arrayCallbackCleanup = () => this.expressionResolver.deleteTemporaryVariable(info.paramName)
      } else {
        // `items.map(({ size }) => ...)` / `items.map(item => ...t(`${item.size}`))`
        // where `items` is typed as an array of an object shape.
        arrayCallbackCleanup = this.tryBindObjectArrayCallback(node)
      }
    } else if (node.type === 'ForOfStatement') {
      arrayCallbackCleanup = this.tryBindForOfLoop(node)
    }

    // --- RECURSION ---
    // Recurse into the children of the current node
    for (const key in node) {
      if (key === 'span') continue

      const child = node[key]
      if (Array.isArray(child)) {
        // Pre-scan array children in THREE passes:
        //   Pass 1 — variables WITH init (arrays, objects, strings, fns) + enums
        //   Pass 2 — type aliases + functions (may depend on pass-1 arrays)
        //   Pass 3 — `declare const x: Type` (no init; depends on pass-2 type aliases)
        // This ordering ensures e.g.:
        //   const OPTS = ['a','b'] as const          → pass 1
        //   type T = (typeof OPTS)[number]            → pass 2 (resolves OPTS)
        //   declare const v: T                        → pass 3 (resolves T)

        // ── Pass 1: variables with init ──────────────────────────────────────
        for (const item of child) {
          if (!item || typeof item !== 'object') continue

          // Direct declarator (rare)
          if (item.type === 'VariableDeclarator' && item.init) {
            this.scopeManager.handleVariableDeclarator(item)
            this.expressionResolver.captureVariableDeclarator(item)
            continue
          }
          // enum declarations
          if (item.id && Array.isArray(item.members)) {
            this.expressionResolver.captureEnumDeclaration(item)
          }
          // Bare VariableDeclaration — only declarators that have an init
          if (item.type === 'VariableDeclaration' && Array.isArray(item.declarations)) {
            for (const decl of item.declarations) {
              if (decl?.type === 'VariableDeclarator' && decl.init) {
                this.scopeManager.handleVariableDeclarator(decl)
                this.expressionResolver.captureVariableDeclarator(decl)
              }
            }
          }
          // ExportDeclaration wrapping VariableDeclaration — only inited declarators
          if ((item.type === 'ExportDeclaration' || item.type === 'ExportNamedDeclaration') && item.declaration) {
            const inner = item.declaration
            if (inner.type === 'VariableDeclaration' && Array.isArray(inner.declarations)) {
              for (const vd of inner.declarations) {
                if (vd?.type === 'VariableDeclarator' && vd.init) {
                  this.scopeManager.handleVariableDeclarator(vd)
                  this.expressionResolver.captureVariableDeclarator(vd)
                }
              }
            }
          }
        }

        // ── Pass 2: type aliases + functions ─────────────────────────────────
        for (const item of child) {
          if (!item || typeof item !== 'object') continue

          if (item.type === 'TsTypeAliasDeclaration' || item.type === 'TSTypeAliasDeclaration' || item.type === 'TsTypeAliasDecl') {
            this.expressionResolver.captureTypeAliasDeclaration(item)
          }
          if (item.type === 'FunctionDeclaration' || item.type === 'FnDecl') {
            this.expressionResolver.captureFunctionDeclaration(item)
          }
          if ((item.type === 'ExportDeclaration' || item.type === 'ExportNamedDeclaration') && item.declaration) {
            const inner = item.declaration
            if (inner.type === 'TsTypeAliasDeclaration' || inner.type === 'TSTypeAliasDeclaration' || inner.type === 'TsTypeAliasDecl') {
              this.expressionResolver.captureTypeAliasDeclaration(inner)
            }
            if (inner.type === 'FunctionDeclaration' || inner.type === 'FnDecl') {
              this.expressionResolver.captureFunctionDeclaration(inner)
            }
          }
        }

        // ── Pass 3: `declare const x: Type` — no init, depends on type aliases ─
        // Also re-processes ArrayPattern destructuring (e.g. useState<T>) whose
        // type argument resolution failed in Pass 1 because typeAliasTable was empty.
        for (const item of child) {
          if (!item || typeof item !== 'object') continue

          // Direct declarator with no init
          if (item.type === 'VariableDeclarator' && !item.init) {
            this.scopeManager.handleVariableDeclarator(item)
            this.expressionResolver.captureVariableDeclarator(item)
            continue
          }
          // ArrayPattern destructuring with init — re-run now that type aliases are populated
          if (item.type === 'VariableDeclarator' && item.init && item.id?.type === 'ArrayPattern') {
            this.expressionResolver.captureVariableDeclarator(item)
            continue
          }
          // VariableDeclaration — process no-init declarators and re-process ArrayPattern ones
          if (item.type === 'VariableDeclaration' && Array.isArray(item.declarations)) {
            for (const decl of item.declarations) {
              if (!decl.init) {
                this.scopeManager.handleVariableDeclarator(decl)
                this.expressionResolver.captureVariableDeclarator(decl)
              } else if (decl.id?.type === 'ArrayPattern') {
                this.expressionResolver.captureVariableDeclarator(decl)
              }
            }
          }
          // ExportDeclaration wrapping — same logic
          if ((item.type === 'ExportDeclaration' || item.type === 'ExportNamedDeclaration') && item.declaration) {
            const inner = item.declaration
            if (inner.type === 'VariableDeclaration' && Array.isArray(inner.declarations)) {
              for (const vd of inner.declarations) {
                if (!vd.init) {
                  this.scopeManager.handleVariableDeclarator(vd)
                  this.expressionResolver.captureVariableDeclarator(vd)
                } else if (vd.id?.type === 'ArrayPattern') {
                  this.expressionResolver.captureVariableDeclarator(vd)
                }
              }
            }
          }
        }
        for (const item of child) {
          // Be less strict: if it's a non-null object, walk it.
          // This allows traversal into nodes that might not have a `.type` property
          // but still contain other valid AST nodes.
          if (item && typeof item === 'object') {
            this.walk(item)
          }
        }
      } else if (child && typeof child === 'object') {
        // The condition for single objects should be the same as for array items.
        // Do not require `child.type`. This allows traversal into class method bodies.
        this.walk(child)
      }
    }
    // --- END RECURSION ---

    // Remove temporary callback param binding if one was injected for this node
    arrayCallbackCleanup?.()
    leaveParameters?.()

    // LEAVE SCOPE for functions
    if (isNewScope) {
      // Remove temporary parameter type bindings
      if (paramTemporaries) {
        for (const name of paramTemporaries) {
          this.expressionResolver.deleteTemporaryVariable(name)
        }
      }
      if (paramDefaults) {
        for (const name of paramDefaults) this.scopeManager.deleteParamDefault(name)
      }
      if (paramObjectTemporaries) {
        for (const name of paramObjectTemporaries) {
          this.expressionResolver.deleteTemporaryObjectVariable(name)
        }
      }
      if (paramArrayTemporaries) {
        for (const name of paramArrayTemporaries) {
          this.expressionResolver.deleteArrayElementMembers(name)
        }
      }
      paramUnbinds?.forEach(unbind => unbind())
      this.scopeManager.exitScope()
    }

    // LEAVE CLASS SCOPE for classes
    if (isNewClassScope) {
      this.scopeManager.exitClassScope()
    }
  }

  /**
   * `const { t } = props` / `const { t } = this.props` where `props.t` / `this.props.t` is bound:
   * binds the destructured `t`, and only that, so other props are not taken for translation functions.
   */
  private bindDestructuredT (id: any, init: any): void {
    if (id?.type !== 'ObjectPattern') return
    const source = init?.type === 'Identifier'
      ? init.value
      : (init?.type === 'MemberExpression' && init.object?.type === 'ThisExpression' && init.property?.type === 'Identifier' ? `this.${init.property.value}` : undefined)
    const scope = source ? this.scopeManager.getVarFromScope(`${source}.t`) : undefined
    if (!scope) return
    for (const prop of id.properties ?? []) {
      if (prop.key?.type !== 'Identifier' || prop.key.value !== 't') continue
      let local = prop.type === 'KeyValuePatternProperty' ? prop.value : prop.key
      if (local?.type === 'AssignmentPattern') local = local.left
      if (local?.type === 'Identifier') this.scopeManager.setVarInScope(local.value, scope)
    }
  }

  /**
   * Finds the components wrapped by react-i18next's `withTranslation(ns, { keyPrefix })`, also
   * through `connect(…)(…)`, `compose(…)`, `memo` and `forwardRef`: an inline function or class,
   * or one declared in the file. Their `t` prop is bound to that namespace and keyPrefix while they
   * are walked; a component wrapped in another file is not.
   */
  private collectWithTranslationComponents (body: any[]): void {
    this.withTranslationNames = new Set()
    this.translationNames = new Set()
    for (const item of body) {
      if (item.type !== 'ImportDeclaration' || !/^(react|next)-i18next(\/|$)/.test(item.source.value)) continue
      for (const specifier of item.specifiers) {
        if (specifier.type !== 'ImportSpecifier') continue
        const imported = specifier.imported?.value ?? specifier.local.value
        if (imported === 'withTranslation') this.withTranslationNames.add(specifier.local.value)
        if (imported === 'Translation') this.translationNames.add(specifier.local.value)
      }
    }
    if (this.withTranslationNames.size === 0) return

    // Top-level functions, classes and `const X = …` of the file, by name
    const declared = new Map<string, any>()
    for (const item of body) {
      const decl = item.type === 'ExportDeclaration' ? item.declaration : item
      if (decl?.type === 'FunctionDeclaration' || decl?.type === 'ClassDeclaration') declared.set(decl.identifier.value, decl)
      if (decl?.type !== 'VariableDeclaration') continue
      for (const d of decl.declarations) {
        if (d.id?.type === 'Identifier' && d.init) declared.set(d.id.value, d.init)
      }
    }
    // The component in `Comp`, `memo(Comp)`, `connect(…)(Comp)` or an inline function or class
    const resolveComponent = (expr: any, depth = 0): any => {
      expr = unwrapParens(expr)
      if (!expr || depth > 8) return undefined
      if (FUNCTION_TYPES.has(expr.type) || CLASS_TYPES.has(expr.type)) return expr
      if (expr.type === 'Identifier') return resolveComponent(declared.get(expr.value), depth + 1)
      if (expr.type !== 'CallExpression') return undefined
      const wrapped = reactWrapper(expr)?.fn ?? (unwrapParens(expr.callee)?.type === 'CallExpression' ? expr.arguments[0]?.expression : undefined)
      return resolveComponent(wrapped, depth + 1)
    }
    const isWithTranslation = (call: any): boolean =>
      call?.type === 'CallExpression' && call.callee?.type === 'Identifier' && this.withTranslationNames.has(call.callee.value)

    const find = (node: any): void => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const child of node) find(child)
        return
      }
      if (node.type === 'CallExpression') {
        // `withTranslation(ns, opts)(Comp)` or `compose(…, withTranslation(ns, opts), …)(Comp)`
        const outer = unwrapParens(node.callee)
        const hoc = isWithTranslation(outer)
          ? outer
          : (outer?.type === 'CallExpression' ? outer.arguments.map((a: any) => unwrapParens(a.expression)).find(isWithTranslation) : undefined)
        const component = hoc ? resolveComponent(node.arguments[0]?.expression) : undefined
        if (component) {
          this.passedTScopes.set(component, { ns: hoc.arguments[0]?.expression, keyPrefix: hoc.arguments[1]?.expression, via: 'props' })
        }
      }
      for (const key in node) {
        if (key !== 'span') find(node[key])
      }
    }
    find(body)
  }

  /**
   * The scope of the `t` react-i18next passes to this function or class, if any.
   */
  private passedTScope (node: any): { scope: ScopeInfo, via: 't' | 'props' } | undefined {
    const passed = this.passedTScopes.get(node)
    const scope = passed && this.scopeManager.resolveTranslationScope(passed.ns, passed.keyPrefix)
    return scope ? { scope, via: passed.via } : undefined
  }

  /**
   * `<Translation ns="ns" keyPrefix="kp">{(t) => …}</Translation>`: binds the `t` of the render function.
   */
  private bindTranslationRenderProp (node: any): void {
    const name = node.opening?.name
    if (name?.type !== 'Identifier' || !this.translationNames.has(name.value)) return
    const ns = jsxAttributeValue(node, 'ns')
    const keyPrefix = jsxAttributeValue(node, 'keyPrefix')
    const renderers = [jsxAttributeValue(node, 'children'), ...(node.children ?? []).map((c: any) => c.type === 'JSXExpressionContainer' ? c.expression : undefined)]
    for (const renderer of renderers) {
      const fn = unwrapParens(renderer)
      if (FUNCTION_TYPES.has(fn?.type)) this.passedTScopes.set(fn, { ns, keyPrefix, via: 't' })
    }
  }

  /**
   * If `typeAnn` is a `TFunction<Ns, KPrefix>` type reference, register
   * `paramKey` in the current scope with that namespace / keyPrefix.
   */
  private bindTFunctionParam (paramKey: string, typeAnn: any, typeParamConstraints: Record<string, any> = {}): void {
    // Small helpers to robustly extract the referenced type name and literal string
    const extractTypeName = (ta: any): string | undefined => {
      if (!ta) return undefined
      // Identifier style: { type: 'Identifier', value: 'TFunction' } OR { name: 'TFunction' }
      if (ta.typeName && (ta.typeName.type === 'Identifier')) return ta.typeName.value ?? ta.typeName.name
      if (ta.typeName && ta.typeName.type === 'TsQualifiedName') {
        // Qualified like Foo.TFunction -> try right side
        const right = (ta.typeName.right ?? ta.typeName)
        return right?.value ?? right?.name
      }
      if (ta.typeName && typeof ta.typeName === 'string') return ta.typeName
      if (ta.type === 'Identifier') return ta.value ?? ta.name
      if (ta.id) return ta.id?.value ?? ta.id?.name ?? ta.id
      return undefined
    }

    const extractStringLiteralValue = (node: any): string | undefined => {
      if (!node) return undefined
      // Union (`'a' | 'b'`) or generic constrained to one (`<Ns extends 'a' | 'b'>`):
      // use the first member, mirroring i18next's type-level behaviour (first ns wins).
      // Named aliases (`TFunction<Namespace>`) are deliberately NOT resolved: an
      // app-wide `Namespace` union would otherwise "win" with an arbitrary first entry.
      if (node.type === 'TsUnionType') return extractStringLiteralValue(node.types?.[0])
      if (node.type === 'TsTypeReference' && node.typeName?.type === 'Identifier') {
        return extractStringLiteralValue(typeParamConstraints[node.typeName.value])
      }
      // Handle: typeof SomeConst  → TsTypeQuery { exprName: { value: 'SomeConst' } }
      if (node?.type === 'TsTypeQuery') {
        const name = node.exprName?.value ?? node.exprName?.name
        if (name) return this.scopeManager.resolveSimpleStringIdentifier(name)
      }
      // shapes: TsLiteralType -> { literal: { type: 'StringLiteral', value: 'x' } }
      if (node.type === 'TsLiteralType' && node.literal) return node.literal.value ?? node.literal.raw
      if (node.type === 'StringLiteral' || node.type === 'Str' || node.type === 'Literal') return node.value ?? node.raw ?? node.value
      if (node.literal && (node.literal.type === 'StringLiteral' || node.literal.type === 'Str')) return node.literal.value
      // some SWC builds put the string directly on .value
      if (typeof node.value === 'string') return node.value
      // handle wrapped parameter like { params: [ ... ] } where a literal might be one level deeper
      if (node.params && Array.isArray(node.params) && node.params[0]) return extractStringLiteralValue(node.params[0])
      if (node.typeArguments && Array.isArray(node.typeArguments) && node.typeArguments[0]) return extractStringLiteralValue(node.typeArguments[0])
      if (node.typeParameters && Array.isArray(node.typeParameters) && node.typeParameters[0]) return extractStringLiteralValue(node.typeParameters[0])
      if (node.typeParams && Array.isArray(node.typeParams) && node.typeParams[0]) return extractStringLiteralValue(node.typeParams[0])
      return undefined
    }

    // `ReturnType<typeof useTranslation<'ns', 'kp'>>['t']` is `TFunction<'ns', 'kp'>` spelled indirectly.
    if (typeAnn?.type === 'TsIndexedAccessType' && extractStringLiteralValue(typeAnn.indexType) === 't') {
      const obj = typeAnn.objectType
      const query = obj?.type === 'TsTypeReference' && extractTypeName(obj) === 'ReturnType'
        ? (obj.typeParams?.params?.[0] ?? obj.typeArguments?.params?.[0])
        : undefined
      const hookName = query?.type === 'TsTypeQuery' ? (query.exprName?.value ?? query.exprName?.name) : undefined
      const hookNames = this.config.extract.useTranslationNames || ['useTranslation', 'getT', 'useT']
      if (hookName && hookNames.some(h => (typeof h === 'string' ? h : h.name) === hookName)) {
        const params = query.typeArguments?.params ?? query.typeArgs?.params ?? []
        const ns = extractStringLiteralValue(params[0])
        const kp = extractStringLiteralValue(params[1])
        if (ns || kp) this.scopeManager.setVarInScope(paramKey, { defaultNs: ns, keyPrefix: kp })
      }
      return
    }

    // Detect TsTypeReference like: TFunction<"my-custom-namespace">
    if (typeAnn && (typeAnn.type === 'TsTypeReference' || typeAnn.type === 'TsTypeRef' || typeAnn.type === 'TsTypeReference')) {
      const finalTypeName = extractTypeName(typeAnn)
      if (finalTypeName === 'TFunction') {
        // support multiple AST shapes for type parameters:
        // - typeAnn.typeParameters?.params?.[0]
        // - typeAnn.typeArguments?.params?.[0]
        // - typeAnn.typeParams?.[0] / typeAnn.params?.[0]
        const candidates = [
          typeAnn.typeParameters?.params?.[0],
          typeAnn.typeParameters?.[0],
          typeAnn.typeArguments?.params?.[0],
          typeAnn.typeArguments?.[0],
          typeAnn.typeParams?.params?.[0],
          typeAnn.typeParams?.[0],
          typeAnn.params?.[0],
          typeAnn.args?.[0],
          typeAnn.typeParameters, // fallback if it's directly the literal
          typeAnn.typeArguments,
          typeAnn.typeParams,
        ]
        let tp: any | undefined
        for (const c of candidates) {
          if (c) { tp = c; break }
        }
        const ns = extractStringLiteralValue(tp)

        // Extract the second type parameter for KPrefix
        // We need to find the second element from the same type parameter list
        const typeParams =
          typeAnn.typeParameters?.params ??
          typeAnn.typeArguments?.params ??
          typeAnn.typeParams?.params ??
          undefined

        let kpFromType: string | undefined
        if (typeParams && typeParams.length >= 2) {
          kpFromType = extractStringLiteralValue(typeParams[1])
        }

        if (ns || kpFromType) {
          this.scopeManager.setVarInScope(paramKey, {
            defaultNs: ns,
            keyPrefix: kpFromType // honour TFunction<Ns, KPrefix>
          })
        }
      }
    }
  }

  /**
   * Find the raw type node of a named member on an object-shaped type
   * annotation (inline `{ t: TFunction<'ns'> }` or a local interface / type
   * alias name).
   */
  private getMemberTypeNode (tsType: any, memberName: string): any | undefined {
    return this.getObjectTypeMembers(tsType).find(m => m.name === memberName)?.typeNode
  }

  /** `{ name, typeNode }` for every property of an object-shaped type annotation. */
  private getObjectTypeMembers (tsType: any): Array<{ name: string; typeNode: any }> {
    if (!tsType) return []
    // `A & { t: TFunction<'ns'> }` / `(A)` → union of the constituents' members
    if (tsType.type === 'TsIntersectionType') return (tsType.types ?? []).flatMap((t: any) => this.getObjectTypeMembers(t))
    if (tsType.type === 'TsParenthesizedType') return this.getObjectTypeMembers(tsType.typeAnnotation)
    let members: any[] | undefined
    if (tsType.type === 'TsTypeLiteral') members = tsType.members
    else if (tsType.type === 'TsTypeReference' && this.expressionResolver.typeRefName(tsType)) {
      members = this.expressionResolver.getObjectTypeMembersRaw(this.expressionResolver.typeRefName(tsType)!)
    }
    if (!Array.isArray(members)) return []
    const out: Array<{ name: string; typeNode: any }> = []
    for (const m of members) {
      if (m?.type !== 'TsPropertySignature') continue
      const name = m.key?.type === 'Identifier' || m.key?.type === 'StringLiteral' ? m.key.value : undefined
      if (name) out.push({ name, typeNode: m.typeAnnotation?.typeAnnotation ?? m.typeAnnotation })
    }
    return out
  }

  /**
   * Type the callbacks of an object literal by the type it is given (#376), as TypeScript
   * does: `const col: ColumnDef<Animal> = { accessorFn: (row) => … }` types `row` by `Animal`.
   * Arrays of them (`ColumnDef<Animal>[]`) too. A parameter's own annotation still wins.
   */
  private bindContextualCallbacks (type: any, init: any): void {
    init = unwrapParens(init)
    while (type?.type === 'TsParenthesizedType') type = type.typeAnnotation
    if (!type || !init) return
    if (init.type === 'ArrayExpression') {
      const elemType = arrayElementType(type)
      for (const elem of elemType ? (init.elements ?? []) : []) {
        if (elem && !elem.spread) this.bindContextualCallbacks(elemType, elem.expression)
      }
      return
    }
    if (init.type !== 'ObjectExpression') return
    // ponytail: a nested literal (`{ columns: [{ accessorFn }] }`) is not typed by its member's type
    for (const prop of init.properties ?? []) {
      // `accessorFn: (row) => …`, `accessorFn: function (row) { … }`, `accessorFn (row) { … }`
      const fn = prop?.type === 'MethodProperty' ? prop : prop?.type === 'KeyValueProperty' ? unwrapParens(prop.value) : undefined
      if (!CALLBACK_TYPES.has(fn?.type)) continue
      const key = prop.key?.type === 'Identifier' || prop.key?.type === 'StringLiteral' ? prop.key.value : undefined
      const types = key === undefined ? undefined : this.expressionResolver.memberParamTypes(type, key)
      if (types?.some(Boolean)) this.contextualParamTypes.set(fn, types)
    }
  }

  /**
   * If `node` is a call like `ARRAY.map(param => ...)` where ARRAY is a known
   * string-array constant, returns the callback's first parameter name and the
   * array values so the caller can inject a temporary variable binding.
   *
   * Also handles:
   *   `Object.keys(MAP).map/forEach(k => ...)`  → param bound to MAP's keys
   *   `Object.values(MAP).map/forEach(v => ...)` → param bound to MAP's values
   */
  private tryGetArrayIterationCallbackInfo (node: any): { paramName: string; values: string[] } | undefined {
    try {
      const callee = node.callee
      if (callee?.type !== 'MemberExpression') return undefined
      const prop = callee.property
      if (prop?.type !== 'Identifier') return undefined
      const elementParamIndex = ITERATION_METHODS[prop.value as keyof typeof ITERATION_METHODS]
      if (elementParamIndex === undefined) return undefined

      const obj = callee.object

      // ── Case 1: KNOWN_ARRAY.map(x => ...) / ([1, 2] as const).map(x => ...)
      const values = this.expressionResolver.arrayValuesOf(obj)
      if (values?.length) return this.extractCallbackParam(node, values, elementParamIndex)

      // ── Case 2: Object.keys(MAP).map(k => ...) ────────────────────────────
      //            Object.values(MAP).map(v => ...)
      // callee.object is a CallExpression: Object.keys(...) / Object.values(...)
      if (obj?.type === 'CallExpression') {
        const innerCallee = obj.callee
        // Must be `Object.keys` or `Object.values`
        if (
          innerCallee?.type === 'MemberExpression' &&
          innerCallee.object?.type === 'Identifier' &&
          innerCallee.object.value === 'Object' &&
          innerCallee.property?.type === 'Identifier' &&
          (innerCallee.property.value === 'keys' || innerCallee.property.value === 'values')
        ) {
          const isKeys = innerCallee.property.value === 'keys'
          // The single argument to Object.keys/values must be a known identifier
          const mapArg = this.expressionResolver.unwrapNamespace(obj.arguments?.[0]?.expression)
          if (mapArg?.type === 'Identifier') {
            const values = isKeys
              ? this.expressionResolver.getObjectKeys(mapArg.value)
              : Object.values(this.expressionResolver.getObjectMap(mapArg.value) ?? {})
            if (values?.length) {
              return this.extractCallbackParam(node, values, elementParamIndex)
            }
          }
        }
      }

      return undefined
    } catch {
      return undefined
    }
  }

  /**
   * If `node` is `for (const unit of KNOWN_ARRAY)` — or the destructured
   * `for (const { unit } of KNOWN_ARRAY_OF_OBJECTS)` — binds the loop variable
   * for the duration of the loop body, the same way `.map()`/`.forEach()`
   * callback parameters are bound.
   *
   * Returns a cleanup function, or undefined when nothing was bound.
   */
  private tryBindForOfLoop (node: any): (() => void) | undefined {
    try {
      const source = node.right

      const left = node.left
      const pat = left?.type === 'VariableDeclaration' ? left.declarations?.[0]?.id : left

      // `for (const unit of ['day', 'hour'] as const)`
      if (pat?.type === 'Identifier') {
        const values = this.expressionResolver.arrayValuesOf(source)
        if (values?.length) {
          this.expressionResolver.setTemporaryVariable(pat.value, values)
          return () => this.expressionResolver.deleteTemporaryVariable(pat.value)
        }
        // `for (const item of items)` so `item.unit` resolves
        const members = this.expressionResolver.arrayMembersOf(source)
        if (members) {
          this.expressionResolver.setTemporaryObjectVariable(pat.value, members)
          return () => this.expressionResolver.deleteTemporaryObjectVariable(pat.value)
        }
        return undefined
      }

      // `for (const { unit } of [{ unit: 'day' }, …] as const)`
      if (pat?.type === 'ObjectPattern') return this.expressionResolver.bindPattern(pat, this.expressionResolver.arrayMembersOf(source))

      return undefined
    } catch {
      return undefined
    }
  }

  /**
   * If `node` is `items.map(cb)` (or forEach/flatMap/…) where `items` is typed
   * as an array of an object shape (`items: IProps[]`), binds the callback
   * parameter to the element type for the duration of the callback body:
   *
   *   items.map(({ size }) => t(`some|${size}`))   → `size` bound to the union
   *   items.map(item => t(`some|${item.size}`))    → `item` bound to the members
   *
   * Returns a cleanup function, or undefined when nothing was bound.
   */
  private tryBindObjectArrayCallback (node: any): (() => void) | undefined {
    try {
      const callee = node.callee
      if (callee?.type !== 'MemberExpression') return undefined
      const prop = callee.property
      if (prop?.type !== 'Identifier') return undefined
      const elementParamIndex = ITERATION_METHODS[prop.value as keyof typeof ITERATION_METHODS]
      if (elementParamIndex === undefined) return undefined
      const members = this.expressionResolver.arrayMembersOf(callee.object)
      if (!members) return undefined

      const callbackArg = node.arguments?.[0]?.expression
      const params: any[] = callbackArg?.params ?? callbackArg?.parameters ?? []
      const firstParam = params[elementParamIndex]
      if (!firstParam) return undefined

      const pat = firstParam.pat ?? firstParam.pattern ?? firstParam

      // Destructured element: `({ size }) => …` / `({ size: s }) => …`
      if (pat.type === 'ObjectPattern') return this.expressionResolver.bindPattern(pat, members)

      // Whole element: `item => …` so `item.size` resolves
      if (pat.type === 'Identifier') {
        this.expressionResolver.setTemporaryObjectVariable(pat.value, members)
        return () => this.expressionResolver.deleteTemporaryObjectVariable(pat.value)
      }

      return undefined
    } catch {
      return undefined
    }
  }

  /**
   * Extracts the element callback parameter identifier from an iteration call node
   * and pairs it with the provided values array. `paramIndex` is the position of
   * the element parameter (0 for map/forEach/…, 1 for reduce's `(acc, el)`).
   */
  private extractCallbackParam (node: any, values: string[], paramIndex = 0): { paramName: string; values: string[] } | undefined {
    const callbackArg = node.arguments?.[0]?.expression
    if (!callbackArg) return undefined

    const params: any[] = callbackArg.params ?? callbackArg.parameters ?? []
    const firstParam = params[paramIndex]
    if (!firstParam) return undefined

    const ident: any =
      firstParam.type === 'Identifier'
        ? firstParam
        : firstParam.type === 'Param' && firstParam.pat?.type === 'Identifier'
          ? firstParam.pat
          : firstParam.type === 'AssignmentPattern' && firstParam.left?.type === 'Identifier'
            ? firstParam.left
            : null

    if (!ident) return undefined
    return { paramName: ident.value, values }
  }

  /**
   * Retrieves variable information from the scope chain.
   * Searches from innermost to outermost scope.
   *
   * @param name - Variable name to look up
   * @returns Scope information if found, undefined otherwise
   *
   * @private
   */
  public getVarFromScope (name: string): ScopeInfo | undefined {
    return this.scopeManager.getVarFromScope(name)
  }

  /**
   * Sets the current file path and code used by the extractor.
   */
  public setCurrentFile (file: string, code: string): void {
    this.currentFile = file
    this.currentCode = code
    this.expressionResolver.setCurrentFile(file)
  }

  /**
   * Returns the currently set file path.
   *
   * @returns The current file path as a string, or `undefined` if no file has been set.
   * @remarks
   * Use this to retrieve the file context that was previously set via `setCurrentFile`.
   */
  public getCurrentFile (): string {
    return this.currentFile
  }

  /**
   * @returns The full source code string for the file currently under processing.
   */
  public getCurrentCode (): string {
    return this.currentCode
  }
}
