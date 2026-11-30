import type { Program, Node } from '@swc-next/core'
import type { PluginContext, I18nextToolkitConfig, Logger, ASTVisitorHooks, ScopeInfo, ExtractedKey } from '../../types.js'
import { ScopeManager } from '../parsers/scope-manager.js'
import { ExpressionResolver } from '../parsers/expression-resolver.js'
import { CallExpressionHandler } from '../parsers/call-expression-handler.js'
import { JSXHandler } from '../parsers/jsx-handler.js'
import { unwrapParens } from '../parsers/ast-utils.js'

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
  if (type?.type !== 'TSTypeReference') return undefined
  const name = type.typeName?.type === 'TSQualifiedName' ? type.typeName.right?.name : type.typeName?.name
  return COMPONENT_TYPES.has(name) ? type.typeArguments?.params?.[0] : undefined
}

// `memo(fn)` / `forwardRef(fn)` → `fn`, and which type argument types its props:
// `memo<Props>` → 0, `forwardRef<Ref, Props>` → 1
const PROPS_TYPE_ARG: Record<string, number> = { memo: 0, forwardRef: 1 }
function reactWrapper (node: any): { fn: any, propsTypeIndex: number } | undefined {
  if (node?.type !== 'CallExpression') return undefined
  const name = node.callee?.type === 'MemberExpression' ? node.callee.property?.name : node.callee?.name
  const propsTypeIndex = PROPS_TYPE_ARG[name]
  return propsTypeIndex === undefined ? undefined : { fn: unwrapParens(node.arguments?.[0]), propsTypeIndex }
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
  public preScanForConstants (node: Program): void {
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
        // Enums → ExpressionResolver.sharedEnumTable. Needed in pre-scan so
        // that function bodies referencing enum members (e.g. `return
        // OrganizationType.ROUTING`) can be resolved by the body-inference
        // branch of captureFunctionDeclaration when we hit the function later
        // in the same file.
        this.expressionResolver.captureEnumDeclaration(node)
        break
      case 'TSTypeAliasDeclaration':
        // Type aliases → ExpressionResolver.sharedTypeAliasTable
        this.expressionResolver.captureTypeAliasDeclaration(node)
        break
      case 'TSInterfaceDeclaration':
        // Interfaces → ExpressionResolver.objectTypeTable, so params typed by
        // them (`{ size }: IProps`) resolve to their string-literal unions.
        this.expressionResolver.captureInterfaceDeclaration(node)
        break
      case 'FunctionDeclaration':
      case 'TSDeclareFunction':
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
      if (key === 'start' || key === 'end') continue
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
   * @param node - The root program node to traverse
   */
  public visit (node: Program): void {
    // Reset any per-file scope state to avoid leaking scopes between files.
    this.scopeManager.reset()
    // Reset per-file captured variables in the expression resolver so variables from other files don't leak.
    this.expressionResolver.resetFileSymbols()
    this.scopeManager.enterScope() // Create the root scope for the file
    this.jsxHandler.setReactI18nextImports(node.body ?? [])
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
      node.type === 'ClassExpression'
    ) {
      this.scopeManager.enterClassScope()
      isNewClassScope = true

      const classBody: any[] = Array.isArray(node.body) ? node.body : (node.body?.body ?? [])
      for (const member of classBody) {
        if (!member || typeof member !== 'object') continue
        if (member.type === 'PropertyDefinition') {
          let fieldName: string | undefined
          const key = member.key
          if (key?.type === 'Identifier') fieldName = key.name
          else if (key?.type === 'PrivateIdentifier') fieldName = '#' + key.name
          if (!fieldName) continue
          this.scopeManager.registerClassField(fieldName, member.value)
        }
      }
    }
    // Any function, also a method or constructor: its parameters hide the values declared
    // under their names while its body is walked (#316)
    const leaveParameters = Array.isArray(node.params) ? this.expressionResolver.enterParameters(node) : undefined

    // ENTER SCOPE for functions
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'FunctionExpression'
    ) {
      this.scopeManager.enterScope()
      isNewScope = true

      // `<Ns extends 'a' | 'b'>(t: TFunction<Ns>)` → constraint lookup for type params
      const typeParamConstraints: Record<string, any> = {}
      for (const tp of (node.typeParameters?.params ?? [])) {
        const name = tp?.name?.name
        if (name && tp.constraint) typeParamConstraints[name] = tp.constraint
      }

      const params = Array.isArray(node.params) ? node.params : []
      for (const p of params) {
        // handle common param shapes: Identifier, AssignmentPattern (default), RestElement, TSParameterProperty
        let ident: any
        if (!p) continue
        // The props of `const C: React.FC<Props> = (props) => …` are typed by `Props`
        const inheritedType = p === params[0] ? this.componentPropsTypes.get(node) : undefined

        // Unwrap TSParameterProperty (`constructor(private t: TFunction<'ns'>)`)
        const pat = p.type === 'TSParameterProperty' ? p.parameter : p
        // Destructured object param: `function f({ size }: IProps)`.
        // Bind each destructured local name to its interface member's values.
        if (pat?.type === 'ObjectPattern') {
          const patType = pat.typeAnnotation?.typeAnnotation ?? pat.typeAnnotation ?? inheritedType
          const members = this.expressionResolver.resolveTypeMembers(patType)
          for (const prop of (pat.properties ?? [])) {
            if (prop?.type !== 'Property') continue
            const memberName = prop.key?.type === 'Identifier'
              ? prop.key.name
              : (prop.key?.type === 'Literal' ? String(prop.key.value) : undefined)
            const localNode = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value
            const localName = localNode?.type === 'Identifier' ? localNode.name : undefined
            if (!memberName || !localName) continue
            // `({ ns = 'x' })` → `useTranslation(ns)` resolves to the default
            const defaultNode = prop.value?.type === 'AssignmentPattern' ? prop.value.right : undefined
            if (defaultNode?.type === 'Literal' && typeof defaultNode.value === 'string') {
              this.scopeManager.setParamDefault(localName, defaultNode.value)
              if (!paramDefaults) paramDefaults = []
              paramDefaults.push(localName)
            }
            // `({ t }: { t: TFunction<'ns'> })` → bind `t` to that namespace
            this.bindTFunctionParam(localName, this.getMemberTypeNode(patType, memberName), typeParamConstraints)
          }
          // `({ size }: IProps)`, `({ Bar }: DeepObject)` → `Bar.status`, `({ Bar: { status } }: DeepObject)`
          const unbind = this.expressionResolver.bindPattern(pat, members)
          if (unbind) (paramUnbinds ??= []).push(unbind)
          continue
        }

        // direct identifier (arrow fn params, function params, etc.)
        if (pat?.type === 'Identifier') ident = pat
        // default params: (x = ...) -> AssignmentPattern.left
        else if (pat?.type === 'AssignmentPattern' && pat.left?.type === 'Identifier') ident = pat.left
        // rest: (...args)
        else if (pat?.type === 'RestElement' && pat.argument?.type === 'Identifier') ident = pat.argument

        if (!ident) continue
        const paramKey = ident.name as string | undefined
        if (!paramKey) continue

        // `(ns = 'x') =>` → `useTranslation(ns)` resolves to the default
        const assign = pat?.type === 'AssignmentPattern' ? pat : undefined
        if (assign?.right?.type === 'Literal' && typeof assign.right.value === 'string') {
          this.scopeManager.setParamDefault(paramKey, assign.right.value)
          if (!paramDefaults) paramDefaults = []
          paramDefaults.push(paramKey)
        }

        // Try to locate TypeScript type node carried on the identifier.
        const rawTypeAnn: any = (ident.typeAnnotation ?? pat.typeAnnotation ?? (pat.left && pat.left.typeAnnotation) ?? inheritedType) as any
        const typeAnn: any | undefined = rawTypeAnn?.type === 'TSTypeAnnotation'
          ? rawTypeAnn.typeAnnotation
          : rawTypeAnn

        this.bindTFunctionParam(paramKey, typeAnn, typeParamConstraints)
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
        break
      }
      case 'TSEnumDeclaration':
        // capture enums into resolver symbol table
        this.expressionResolver.captureEnumDeclaration(node)
        break
      // pattern 2: capture type aliases so `declare const x: Alias` can be resolved
      case 'TSTypeAliasDeclaration':
        this.expressionResolver.captureTypeAliasDeclaration(node)
        break
      case 'TSInterfaceDeclaration':
        this.expressionResolver.captureInterfaceDeclaration(node)
        break
      // pattern 3: capture function return types so `t(fn())` can be resolved
      case 'FunctionDeclaration':
      case 'TSDeclareFunction':
        this.expressionResolver.captureFunctionDeclaration(node)
        break
      case 'CallExpression': {
        this.callExpressionHandler.handleCallExpression(node, this.scopeManager.getVarFromScope.bind(this.scopeManager))
        // `forwardRef<Ref, Props>((props, ref) => …)` / `memo<Props>((props) => …)`
        const wrapper = reactWrapper(node)
        const propsType = wrapper && node.typeArguments?.params?.[wrapper.propsTypeIndex]
        if (propsType && wrapper.fn) this.componentPropsTypes.set(wrapper.fn, propsType)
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
      if (key === 'start' || key === 'end') continue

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
          if (item.type === 'TSEnumDeclaration') {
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
          // ExportNamedDeclaration wrapping VariableDeclaration or TSEnumDeclaration
          if (item.type === 'ExportNamedDeclaration' && item.declaration) {
            const inner = item.declaration
            if (inner.type === 'TSEnumDeclaration') {
              this.expressionResolver.captureEnumDeclaration(inner)
            }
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

          if (item.type === 'TSTypeAliasDeclaration') {
            this.expressionResolver.captureTypeAliasDeclaration(item)
          }
          if (item.type === 'FunctionDeclaration' || item.type === 'TSDeclareFunction') {
            this.expressionResolver.captureFunctionDeclaration(item)
          }
          if (item.type === 'ExportNamedDeclaration' && item.declaration) {
            const inner = item.declaration
            if (inner.type === 'TSTypeAliasDeclaration') {
              this.expressionResolver.captureTypeAliasDeclaration(inner)
            }
            if (inner.type === 'FunctionDeclaration' || inner.type === 'TSDeclareFunction') {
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
          // ExportNamedDeclaration wrapping — same logic
          if (item.type === 'ExportNamedDeclaration' && item.declaration) {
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
   * If `typeAnn` is a `TFunction<Ns, KPrefix>` type reference, register
   * `paramKey` in the current scope with that namespace / keyPrefix.
   */
  private bindTFunctionParam (paramKey: string, typeAnn: any, typeParamConstraints: Record<string, any> = {}): void {
    // Small helpers to robustly extract the referenced type name and literal string
    const extractTypeName = (ta: any): string | undefined => {
      if (!ta) return undefined
      if (ta.typeName?.type === 'Identifier') return ta.typeName.name
      if (ta.typeName?.type === 'TSQualifiedName') {
        const right = ta.typeName.right ?? ta.typeName
        return right?.name
      }
      if (ta.type === 'Identifier') return ta.name
      if (ta.id) return ta.id?.name ?? ta.id
      return undefined
    }

    const extractStringLiteralValue = (node: any): string | undefined => {
      if (!node) return undefined
      // Union (`'a' | 'b'`) or generic constrained to one (`<Ns extends 'a' | 'b'>`):
      // use the first member, mirroring i18next's type-level behaviour (first ns wins).
      // Named aliases (`TFunction<Namespace>`) are deliberately NOT resolved: an
      // app-wide `Namespace` union would otherwise "win" with an arbitrary first entry.
      if (node.type === 'TSUnionType') return extractStringLiteralValue(node.types?.[0])
      if (node.type === 'TSTypeReference' && node.typeName?.type === 'Identifier') {
        return extractStringLiteralValue(typeParamConstraints[node.typeName.name])
      }
      // Handle: typeof SomeConst  → TSTypeQuery { exprName: { name: 'SomeConst' } }
      if (node.type === 'TSTypeQuery') {
        const name = node.exprName?.name
        if (name) return this.scopeManager.resolveSimpleStringIdentifier(name)
      }
      // shapes: TSLiteralType -> { literal: { type: 'Literal', value: 'x' } }
      if (node.type === 'TSLiteralType' && node.literal) {
        return typeof node.literal.value === 'string' ? node.literal.value : undefined
      }
      if (node.type === 'Literal' && typeof node.value === 'string') return node.value
      if (node.params && Array.isArray(node.params) && node.params[0]) return extractStringLiteralValue(node.params[0])
      return undefined
    }

    // `ReturnType<typeof useTranslation<'ns', 'kp'>>['t']` is `TFunction<'ns', 'kp'>` spelled indirectly.
    if (typeAnn?.type === 'TSIndexedAccessType' && extractStringLiteralValue(typeAnn.indexType) === 't') {
      const obj = typeAnn.objectType
      const query = obj?.type === 'TSTypeReference' && extractTypeName(obj) === 'ReturnType'
        ? obj.typeArguments?.params?.[0]
        : undefined
      const hookName = query?.type === 'TSTypeQuery' ? query.exprName?.name : undefined
      const hookNames = this.config.extract.useTranslationNames || ['useTranslation', 'getT', 'useT']
      if (hookName && hookNames.some(h => (typeof h === 'string' ? h : h.name) === hookName)) {
        const params = query.typeArguments?.params ?? []
        const ns = extractStringLiteralValue(params[0])
        const kp = extractStringLiteralValue(params[1])
        if (ns || kp) this.scopeManager.setVarInScope(paramKey, { defaultNs: ns, keyPrefix: kp })
      }
      return
    }

    // Detect TSTypeReference like: TFunction<"my-custom-namespace">
    if (typeAnn && typeAnn.type === 'TSTypeReference') {
      const finalTypeName = extractTypeName(typeAnn)
      if (finalTypeName === 'TFunction') {
        const typeParams = typeAnn.typeArguments?.params
        const ns = extractStringLiteralValue(typeParams?.[0])
        const kpFromType = typeParams && typeParams.length >= 2
          ? extractStringLiteralValue(typeParams[1])
          : undefined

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
    if (tsType.type === 'TSIntersectionType') return (tsType.types ?? []).flatMap((t: any) => this.getObjectTypeMembers(t))
    if (tsType.type === 'TSParenthesizedType') return this.getObjectTypeMembers(tsType.typeAnnotation)
    let members: any[] | undefined
    if (tsType.type === 'TSTypeLiteral') members = tsType.members
    else if (tsType.type === 'TSTypeReference' && this.expressionResolver.typeRefName(tsType)) {
      members = this.expressionResolver.getObjectTypeMembersRaw(this.expressionResolver.typeRefName(tsType)!)
    }
    if (!Array.isArray(members)) return []
    const out: Array<{ name: string; typeNode: any }> = []
    for (const m of members) {
      if (m?.type !== 'TSPropertySignature') continue
      const name = m.key?.type === 'Identifier'
        ? m.key.name
        : (m.key?.type === 'Literal' && typeof m.key.value === 'string' ? m.key.value : undefined)
      if (name) out.push({ name, typeNode: m.typeAnnotation?.typeAnnotation ?? m.typeAnnotation })
    }
    return out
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
      const elementParamIndex = ITERATION_METHODS[prop.name as keyof typeof ITERATION_METHODS]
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
          innerCallee.object.name === 'Object' &&
          innerCallee.property?.type === 'Identifier' &&
          (innerCallee.property.name === 'keys' || innerCallee.property.name === 'values')
        ) {
          const isKeys = innerCallee.property.name === 'keys'
          // The single argument to Object.keys/values must be a known identifier
          const mapArg = this.expressionResolver.unwrapNamespace(obj.arguments?.[0])
          if (mapArg?.type === 'Identifier') {
            const values = isKeys
              ? this.expressionResolver.getObjectKeys(mapArg.name)
              : Object.values(this.expressionResolver.getObjectMap(mapArg.name) ?? {})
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
          this.expressionResolver.setTemporaryVariable(pat.name, values)
          return () => this.expressionResolver.deleteTemporaryVariable(pat.name)
        }
        // `for (const item of items)` so `item.unit` resolves
        const members = this.expressionResolver.arrayMembersOf(source)
        if (members) {
          this.expressionResolver.setTemporaryObjectVariable(pat.name, members)
          return () => this.expressionResolver.deleteTemporaryObjectVariable(pat.name)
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
      const elementParamIndex = ITERATION_METHODS[prop.name as keyof typeof ITERATION_METHODS]
      if (elementParamIndex === undefined) return undefined
      const members = this.expressionResolver.arrayMembersOf(callee.object)
      if (!members) return undefined

      const callbackArg = node.arguments?.[0]
      const params: any[] = callbackArg?.params ?? []
      const firstParam = params[elementParamIndex]
      if (!firstParam) return undefined

      // Destructured element: `({ size }) => …` / `({ size: s }) => …`
      if (firstParam.type === 'ObjectPattern') return this.expressionResolver.bindPattern(firstParam, members)

      // Whole element: `item => …` so `item.size` resolves
      if (firstParam.type === 'Identifier') {
        this.expressionResolver.setTemporaryObjectVariable(firstParam.name, members)
        return () => this.expressionResolver.deleteTemporaryObjectVariable(firstParam.name)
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
    const callbackArg = node.arguments?.[0]
    if (!callbackArg) return undefined

    const params: any[] = callbackArg.params ?? []
    const firstParam = params[paramIndex]
    if (!firstParam) return undefined

    const ident: any =
      firstParam.type === 'Identifier'
        ? firstParam
        : firstParam.type === 'AssignmentPattern' && firstParam.left?.type === 'Identifier'
          ? firstParam.left
          : null

    if (!ident) return undefined
    return { paramName: ident.name, values }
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
