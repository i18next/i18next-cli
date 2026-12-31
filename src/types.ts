import type { Expression, Node, ObjectExpression } from '@swc/core'

/**
 * Which attributes hold translatable text, per JSX element (the object form of `acceptedAttributes`),
 * e.g. `{ '*': ['!label'], Button: ['label'], 'Select.Option': ['hint'] }`. The same prop name can mean
 * different things on different components: `label` is a button's text but a chart axis's data key.
 */
export type AttributeRules = Record<string, string[]>

/**
 * Main configuration interface for the i18next toolkit.
 * Defines all available options for extraction, type generation, synchronization, and integrations.
 *
 * @example
 * ```typescript
 * const config: I18nextToolkitConfig = {
 *   locales: ['en', 'de', 'fr'],
 *   extract: {
 *     input: ['src/**\/*.{ts,tsx}'],
 *     output: 'locales/{{language}}/{{namespace}}.json',
 *     functions: ['t', 'i18n.t'],
 *     transComponents: ['Trans']
 *   },
 *   types: {
 *     input: ['locales/en/*.json'],
 *     output: 'src/types/i18next.d.ts'
 *   }
 * }
 * ```
 */
export interface I18nextToolkitConfig {
  /** Array of supported locale codes (e.g., ['en', 'de', 'fr']) */
  locales: string[];

  /** Configuration options for translation key extraction */
  extract: {
    /**
     * Glob pattern(s) for source files to scan for translation keys.
     *
     * `node_modules` is skipped in every folder, except for a pattern that names it. Add e.g.
     * `'node_modules/@acme/api-sdk/dist/*.d.ts'` to let the type-aware resolver expand
     * string unions and enums declared by a dependency, or point at a package's sources
     * to extract the keys it ships.
     */
    input: string | string[];

    /** Glob pattern(s) for files to ignore during extraction */
    ignore?: string | string[];

    /** Output path template with placeholders: {{language}} for locale, {{namespace}} for namespace */
    output: string | ((language: string, namespace?: string) => string);

    /**
     * Default namespace when none is specified (default: 'translation').
     * Set to false will not generate any namespace, useful if i.e. the output is a single language json with 1 namespace (and no nesting).
     * When false, the `types` command derives `defaultNS` from the generated resource namespaces, since i18next's type system cannot express `defaultNS: false`.
     */
    defaultNS?: string | false;

    /**
     * Namespace(s) to use as fallback when a key is missing in the current namespace for a locale
     * (like the i18next runtime option, a string or an array of namespaces looked up in order).
     * When set, `extract` will not add a key to another namespace's file if it is already
     * translated in a fallback namespace, and `status` counts such keys as translated.
     */
    fallbackNS?: string | string[] | false;

    /** Separator for nested keys, or false for flat keys (default: '.') */
    keySeparator?: string | false | null;

    /** Separator between namespace and key, or false to disable (default: ':') */
    nsSeparator?: string | false | null;

    /** Separator for context variants (default: '_') */
    contextSeparator?: string;

    /** Separator for plural variants (default: '_') */
    pluralSeparator?: string;

    /** Function names to extract translation calls from (default: ['t', '*.t']) */
    functions?: string[];

    /** JSX component names to extract translations from (default: ['Trans']) */
    transComponents?: string[];

    /**
     * Hook function names that return translation functions.
     * Can be a string for default behavior (ns: arg 0, keyPrefix: arg 1)
     * or an object for custom argument positions.
     * (default: ['useTranslation', 'getT', 'useT'])
     */
    useTranslationNames?: Array<string | {
      name: string;
      nsArg?: number;
      keyPrefixArg?: number;
    }>;

    /** A list of JSX attribute names to ignore when linting for hardcoded strings. */
    ignoredAttributes?: string[];

    /** A list of JSX tag names whose content should be ignored when linting (e.g., 'code', 'pre'). */
    ignoredTags?: string[];

    /** The JSX attributes that hold translatable text.
     *
     * An array is an accept-list of attribute names to exclusively lint (takes precedence over ignoredAttributes).
     * If not provided, the linter will fall back to a recommended built-in accepted-list of common translatable
     * attributes (e.g. `alt`, `title`, `placeholder`, `aria-label`, ...). The recommended list: https://www.i18next.com/cli/configuration#extending-the-recommended-lint-tags-and-attributes
     *
     * An object sets them per JSX element, for `lint` and `instrument`:
     * `{ '*': ['!label'], Button: ['label'], 'Select.Option': ['hint'] }`. A name adds an attribute to the
     * recommended list, `!name` removes it; `'*'` applies first, then the element's own entry. Attribute names
     * are case-insensitive; element keys are case-sensitive and match through `import { X as Y }` aliases.
     */
    acceptedAttributes?: string[] | AttributeRules;

    /** for linting: Optional accept-list of JSX tag names to exclusively lint (takes precedence over ignoredTags).
     *
     * If not provided (and no `extract.acceptedTags` is set), the linter will fall back to a recommended
     * built-in accepted-list of common content-bearing tags (e.g. `p`, `span`, `div`, `button`, `label`, ...).
     * The recommended list: https://www.i18next.com/cli/configuration#extending-the-recommended-lint-tags-and-attributes
     *
     * Pass `'all'` to lint every tag (including custom JSX components); `ignoredTags` still apply.
     */
    acceptedTags?: string[] | 'all';

    /** HTML tags to preserve in Trans component serialization (default: react-i18next's, ['br', 'strong', 'i', 'p']) */
    transKeepBasicHtmlNodesFor?: string[];

    /** Glob patterns for keys to preserve even if not found in source (for dynamic keys) */
    preservePatterns?: string[];

    /**
     * When true, preserves all context variants of keys that use context parameters.
     * For example, if 'friend' is used with context, all variants like 'friend_male',
     * 'friend_female', etc. are preserved even if not explicitly found in source code.
     * (default: false)
     */
    preserveContextVariants?: boolean;

    /**
     * Whether to sort keys alphabetically in output files, or a comparator function to customize the order (default: true).
     * The string preset 'locize' mirrors the key order of locize-published files (plain UTF-16 code-unit sort,
     * as used when locize publishes namespaces), so `extract` followed by `locize-sync`/`locize-download`
     * round-trips without spurious reorder diffs.
     */
    sort?: boolean | 'locize' | ((a: ExtractedKey, b: ExtractedKey) => number);

    /** Number of spaces for JSON indentation (default: 2) */
    indentation?: number | string;

    /** Default value to use for missing translations in secondary languages */
    defaultValue?: string | ((key: string, namespace: string, language: string, value: string) => string);

    /** Primary language that provides default values (default: first locale) */
    primaryLanguage?: string;

    /** Secondary languages that get empty values initially */
    secondaryLanguages?: string[];

    /**
     * Languages that must not receive placeholder keys for newly extracted keys.
     * A key that does not exist in a listed language's file is left out by `extract`
     * and `sync` instead of being written with `defaultValue`, so i18next falls back to
     * `fallbackLng` at runtime instead of resolving an empty string. Existing translations
     * are preserved and unused keys are still removed. `true` omits missing keys for
     * every secondary language. The primary language is never affected.
     * (default: false, every secondary language gets placeholders)
     */
    omitMissingKeys?: boolean | string[];

    /**
     * The format of the output translation files.
     * 'json': Standard JSON file (default)
     * 'json5': JSON5 file
     * 'yaml': YAML file
     * 'js': JavaScript file with ES Module syntax (export default)
     * 'js-esm': JavaScript file with ES Module syntax (export default)
     * 'js-cjs': JavaScript file with CommonJS syntax (module.exports)
     * 'ts': TypeScript file with ES Module syntax and `as const` for type safety
     */
    outputFormat?: 'json' | 'json5' | 'yaml' | 'js' | 'ts' | 'js-esm' | 'js-cjs' | 'ts';

    /**
     * If true, all namespaces will be merged into a single file per language.
     * The `output` path should not contain the `{{namespace}}` placeholder.
     * Example output: `locales/en.js`
     * (default: false)
     */
    mergeNamespaces?: boolean;

    /** If true, keys that are not found in the source code will be removed from translation files. (default: true) */
    removeUnusedKeys?: boolean;

    /**
     * Array of namespace names to ignore during extraction, status, and sync operations.
     * Keys using these namespaces will be excluded from processing.
     * Useful for monorepos where shared namespaces are managed elsewhere.
     * Supports glob patterns, where `*` matches any characters (`'dev.*'`).
     * @example ['shared', 'common', 'dev.*']
     */
    ignoreNamespaces?: string[];

    /**
     * If false, translation keys will not be extracted from comments.
     * (default: true)
     */
    extractFromComments?: boolean;

    /**
     * How many levels of nested object members are followed when a dynamic key reads a typed value,
     * counted from the type the value is declared with or the type an indexed access picks:
     * `deepObject.Foo.Bar.status` reads 3 levels, and `components['schemas']['Pet']` starts at `Pet`.
     * Higher values cost time and memory on large recursive types such as OpenAPI schemas.
     * (default: 5)
     */
    maxTypeDepth?: number;

    // control whether base plural forms are generated when context is present
    generateBasePluralForms?: boolean

    // completely disable plural generation
    disablePlurals?: boolean

    /**
     * When true, generates the union of all configured locales' plural forms for every language.
     * For example, with locales ['en', 'pl'], English normally only gets _one/_other,
     * but with this option it also gets _few/_many (needed by Polish).
     * Only forms required by at least one configured locale are generated.
     * (default: false)
     */
    allPluralForms?: boolean

    /**
     * Prefix for nested translations.
     * (default: '$t(')
     */
    nestingPrefix?: string;

    /**
     * Suffix for nested translations.
     * (default: ')')
     */
    nestingSuffix?: string;

    /**
     * Separator for nested translation options.
     * (default: ',')
     */
    nestingOptionsSeparator?: string;

    /**
     * Interpolation prefix used in defaultValue templates and runtime interpolation.
     * Example: '{{' (default)
     */
    interpolationPrefix?: string;

    /**
     * Interpolation suffix used in defaultValue templates and runtime interpolation.
     * Example: '}}' (default)
     */
    interpolationSuffix?: string;

    /**
     * The syntax of your translation values (default: `'i18next'`).
     * - `'i18next'`: i18next's own format with `{{name}}`, plural and context suffix keys.
     * - `'icu'`: ICU MessageFormat, read by i18next-icu (`{name}`, `{count, plural, ...}`).
     * - `'mf2'`: Unicode MessageFormat 2, read by i18next-mf2 (`{$name}`, `.match`).
     *
     * With `'icu'` or `'mf2'`, `extract`, `status` and `instrument` use one key per message (no plural
     * or context suffix keys, no `$t()` nesting) and write `{name}` / `{$name}` placeholders, `lint`
     * parses every translation value and checks its syntax, its argument names against the primary
     * language and its plural categories per locale, and `types` adds `parseInterpolation: 'icu'` /
     * `'mf2'` (typed arguments, i18next >= 26.5.0) or `parseInterpolation: false` (older i18next) to a
     * newly generated `i18next.d.ts`.
     */
    messageFormat?: 'i18next' | 'icu' | 'mf2';

    /**
     * Custom scorer function for the `instrument` command.
     * When provided, this function is called for every candidate string during
     * instrumentation. It can override the built-in heuristic confidence score.
     *
     * Return a number between 0 and 1 to override the confidence score,
     * or `null` to skip the candidate entirely.
     * Return `undefined` to fall back to the built-in heuristic.
     */
    instrumentScorer?: CustomCandidateScorer;

    /**
     * Warn (or error) when the same ns:key is extracted with different default values.
     * - `true` or `'warn'`: log a warning for each conflict
     * - `'error'`: throw an error on the first conflict, aborting extraction
     * - `false` or omitted: silent (default)
     */
    warnOnConflicts?: boolean | 'warn' | 'error';

    /**
     * Warn (or error) when the extractor has to guess which declaration a name means: a type, interface,
     * enum, constant or function is declared differently in more than one scanned file, and the file reading
     * it neither declares it nor imports it from a file the extractor can follow (it is a global, or comes
     * from a package, an unscanned file, a path outside tsconfig `paths`, or `export { default as X }`).
     * Keys built from it may then come from the wrong declaration. It also reports guesses no key ends up
     * built from, e.g. a parameter typed by a package's `Props` while two scanned files declare their own.
     * - `true` or `'warn'`: log a warning for each such name
     * - `'error'`: abort extraction, listing them
     * - `false` or omitted: silent (default)
     */
    warnOnAmbiguousTypes?: boolean | 'warn' | 'error';
  };

  /** Configuration options for linter */
  lint?: {
    /** A list of JSX attribute names to ignore when linting for hardcoded strings.
     * A name with a `*` is a pattern matched against the attribute name as written (`'data-*'`);
     * a plain name is matched case-insensitively. */
    ignoredAttributes?: string[];

    /** A list of JSX tag names whose content should be ignored when linting (e.g., 'code', 'pre'). */
    ignoredTags?: string[];

    /** for linting: Optional accept-list of JSX attribute names to exclusively lint (takes precedence over ignoredAttributes).
     *
     * If not provided (and no `extract.acceptedAttributes` is set), the linter will fall back to a recommended
     * built-in accepted-list of common translatable attributes (e.g. `alt`, `title`, `placeholder`, `aria-label`, ...).
     * The recommended list: https://www.i18next.com/cli/configuration#extending-the-recommended-lint-tags-and-attributes
     *
     * In the array form, a name with a `*` is a pattern matched against the attribute name as written
     * (`'*Label'` matches `applyButtonLabel`); a plain name is matched case-insensitively.
     *
     * Also takes the per-element object form described at `extract.acceptedAttributes` (here for `lint` only).
     */
    acceptedAttributes?: string[] | AttributeRules;

    /** for linting: Optional accept-list of JSX tag names to exclusively lint (takes precedence over ignoredTags).
     *
     * If not provided (and no `extract.acceptedTags` is set), the linter will fall back to a recommended
     * built-in accepted-list of common content-bearing tags (e.g. `p`, `span`, `div`, `button`, `label`, ...).
     * The recommended list: https://www.i18next.com/cli/configuration#extending-the-recommended-lint-tags-and-attributes
     *
     * Pass `'all'` to lint every tag (including custom JSX components); `ignoredTags` still apply.
     */
    acceptedTags?: string[] | 'all';

    /** Glob pattern(s) for files to ignore during lint (in addition to those defined during extract) */
    ignore?: string | string[];

    /** Enable linting for interpolation parameter errors in translation calls (default: true) */
    checkInterpolationParams?: boolean;

    /**
     * Functions of `extract.functions` whose calls are extracted but not linted, with the same names
     * and patterns (`'mk'`, `'errors.*'`): a marker like `mk('… {{id}}.')` that only marks a key and
     * gets its values later, from `t(error.message, error.params)`. Neither `checkInterpolationParams`
     * nor the concatenation checks look at these calls.
     */
    ignoredFunctions?: string[];

    /** Names of the variables that i18next's `interpolation.defaultVariables` fills in at runtime (e.g. `['appName']`).
     *
     * {@link checkInterpolationParams} does not report them as not provided. A dotted placeholder
     * counts when its root is listed (`{{user.name}}` with `'user'`). Passing one in `t()` is still allowed.
     */
    defaultVariables?: string[];

    /** Lint for string concatenation involving translated strings (default: `'warn'`).
     *
     * Flags patterns like `t('greeting') + ', ' + name` and sentences split across
     * multiple `<Trans>` components joined by literal text, which break in languages
     * that reorder or inflect the pieces. Use a single key with placeholders instead.
     *
     * Accepts a severity level or a boolean:
     * - `'error'` — report as an error; the `lint` command exits non-zero (fails CI).
     * - `'warn'` / `true` — report as a warning; printed but does not fail the run.
     * - `'off'` / `false` — disable the check.
     */
    checkConcatenation?: boolean | 'off' | 'warn' | 'error';

    /** Lint punctuation concatenated onto a translation (default: `'off'`).
     *
     * Flags a literal punctuation sibling next to a `<Trans>` or `{t(...)}`, e.g.
     * `<label><Trans>Email</Trans>:</label>` or `<div>- <Trans>item</Trans></div>`.
     * Punctuation spacing and form differ across languages (French requires a
     * narrow no-break space before `:`, CJK uses fullwidth forms, RTL reorders),
     * so it belongs inside the translation or in semantic markup.
     *
     * Opt-in, since keeping punctuation out of the translation is often deliberate.
     * Accepts the same values as {@link checkConcatenation}; defaults to `'off'`.
     */
    checkPunctuationConcatenation?: boolean | 'off' | 'warn' | 'error';

    /** Compare the placeholders of every locale's translation files with the primary language (default: `'warn'`).
     *
     * For the i18next format: interpolations by name (`{{name}}`, `{{- name}}`, `{{val, number}}`),
     * nested `$t(key)` references and tags (`<0>`, `<1/>`, `<bold>`), except the basic HTML in
     * {@link transKeepBasicHtmlNodesFor}. Plural forms are compared as a group, so `{{count}}` may be
     * left out of `_one` or `_zero`. With
     * `extract.messageFormat` `'icu'` or `'mf2'` the arguments are always checked (as errors) instead.
     *
     * Accepts the same values as {@link checkConcatenation}.
     */
    checkTranslationPlaceholders?: boolean | 'off' | 'warn' | 'error';

    /** Check the numbered tags of `<Trans>` translations against the component's children (default: `'warn'`).
     *
     * `<Trans>` numbers its children, text included: in `Hello{' '}<b>world</b>` the `{' '}` a formatter
     * inserts is child 1 and `<b>` child 2. The tags of the primary language's translation (context and plural
     * forms included) are resolved like react-i18next does at runtime, and a tag that does not render what it
     * wraps is reported: on a text child (`Hello <1>world</1>` renders `Hello  `), past the last child (the
     * markup is lost), empty on an element with text (`<2/>`), or with content on a `<br/>` (React throws).
     * A `<Trans>` with `components` is skipped. Only the primary language is checked;
     * {@link checkTranslationPlaceholders} compares the tags of the other languages with it.
     *
     * Accepts the same values as {@link checkConcatenation}.
     */
    checkTransIndices?: boolean | 'off' | 'warn' | 'error';

    /** Path of the baseline file `lint --update-baseline` writes (default: `'i18next-lint-baseline.json'`).
     *
     * When the file exists, `lint` reports and fails only on issues it does not hold, so existing
     * issues of a codebase do not block CI. Commit the file; run `lint --update-baseline` again to
     * drop fixed issues.
     */
    baseline?: string;
  };

  /** Configuration options for the `status` command */
  status?: {
    /**
     * Glob patterns for keys that `status` should not report (e.g. keys that are
     * intentionally empty in some locales). Same shape as `extract.preservePatterns`;
     * a `ns:` prefix restricts the pattern to one namespace (`common:help.*-href`),
     * otherwise it matches the key in every namespace. Only affects `status`;
     * `extract` still writes and keeps these keys.
     */
    ignoreKeys?: string[];

    /**
     * Report values identical to the primary language, e.g. English copied into `de` (default: `'warn'`).
     *
     * - `'warn'` / `true` — shown as "identical to en", still counted as translated; the exit code is unchanged.
     * - `'error'` — counted as untranslated, so `status` exits non-zero.
     * - `'off'` / `false` — not checked.
     *
     * Skipped: locales of the primary's language (`en-GB` with `en`), values without letters once
     * placeholders, `$t()` and tags are removed, URLs, e-mail addresses and short all-caps words
     * ("OK", "FAQ"). Brand names and other values that stay the same go into {@link ignoreKeys}.
     */
    checkIdentical?: boolean | 'off' | 'warn' | 'error';
  };

  /** Configuration options for TypeScript type generation */
  types?: {
    /**
     * Glob pattern(s) for translation files to generate types from.
     *
     * @example
     * // Flat namespaces (filename only)
     * 'public/locales/en/*.json'
     *
     * @example
     * // Nested namespaces (requires basePath)
     * input: 'public/locales/en/**\/*.json',
     * basePath: 'public/locales/en'
     */
    input: string | string[];

    /**
     * Base path for resolving namespaces from nested directory structures.
     * When set, namespace is derived from the file's path relative to basePath.
     *
     * @example
     * // Enable nested namespaces:
     * input: 'public/locales/en/**\/*.json',
     * basePath: 'public/locales/en'
     * // 'public/locales/en/dashboard/user.json' → namespace: 'dashboard/user'
     * // 'public/locales/en/common.json' → namespace: 'common'
     */
    basePath?: string;

    /** Output path for the main TypeScript definition file */
    output: string;

    /**
     * Enable type-safe selector API.
     *
     * - `false` (default): disabled.
     * - `true`: standard selector typing — primary namespace keys exposed flat on `$`.
     * - `'optimize'`: skip deep type-level processing for very large/deep resources.
     * - `'strict'`: every namespace (primary included) is exposed only under its
     *   own key on `$`. The extractor mirrors this at extraction time: a leading
     *   path segment matching a scope's namespace is always rewritten to
     *   `ns:rest`, including the primary and single-ns hooks. Pairs with i18next
     *   ≥ 26.1.0's runtime `enableSelector: 'strict'` option.
     */
    enableSelector?: boolean | 'optimize' | 'strict';

    /** Path for the separate resources interface file */
    resourcesFile?: string;

    /**
     * Number of spaces or string to use for indentation when generating
     * TypeScript definitions. Falls back to `extract.indentation` when unset.
     */
    indentation?: number | string;
  };

  /** Array of plugins to extend functionality */
  plugins?: Plugin[];

  /** Configuration for Locize integration */
  locize?: {
    /** Locize project ID */
    projectId?: string;

    /** Locize API key (recommended to use environment variables) */
    apiKey?: string;

    /** Version to sync with (default: 'latest') */
    version?: string;

    /** Override the Locize API endpoint (default: https://api.locize.app) */
    apiEndpoint?: string;

    /** Whether to update existing translation values on Locize */
    updateValues?: boolean;

    /** Only sync the source language to Locize */
    sourceLanguageOnly?: boolean;

    /** Compare modification times when syncing */
    compareModificationTime?: boolean;

    /** Specify the cdn endpoint that should be used (depends on which cdn type you've in your locize project) */
    cdnType?: 'standard' | 'pro';

    /** Preview changes without making them */
    dryRun?: boolean;

    /**
     * Request AI/MT auto-translation of newly synced keys (sync only).
     * Requires auto-translation to be enabled in your Locize project settings
     * (on by default for new projects).
     */
    autoTranslate?: boolean;

    /**
     * When auto-translating, `true` sends the results as review proposals for languages that have review proposals
     * enabled, `false` does not. Left out, the Locize API's default applies (sync and migrate). `false`, and migrate
     * in general, require locize-cli >= 12.14.1: older versions drop `false` on sync and reject the option on migrate.
     */
    autoTranslateReview?: boolean;

    /** Restrict auto-translation to these target languages (sync only; defaults to all languages) */
    autoTranslateLanguages?: string[];

    /**
     * Only sync and auto-translate keys that changed on the current git branch
     * compared to the base branch (sync only; requires git and locize-cli >= 12.7).
     * Deletions are skipped.
     */
    changedOnly?: boolean;

    /** Base git branch/ref for changedOnly (default: auto-detect origin/HEAD, then main, then master) */
    changedOnlyBase?: string;
  };
}

type MaybePromise<T> = T | Promise<T>

/**
 * Represents a linter issue reported for a source file.
 */
export interface LintIssue {
  /** The hardcoded text content or interpolation error message */
  text: string;
  /** Line number where the issue was found (0 when unknown, e.g. a key in a YAML translation file) */
  line: number;
  /** Issue category. `messageFormat` (`extract.messageFormat` `'icu'` or `'mf2'`) and `placeholder` (i18next format) issues are reported for translation files, `transIndex` for the `<Trans>` whose translation it checks. */
  type?: 'hardcoded' | 'interpolation' | 'concatenation' | 'messageFormat' | 'placeholder' | 'transIndex';
  /** Severity of the issue. Defaults to 'error' (fails the lint run / CI); 'warning' is
   * reported but does not fail the run. Concatenation issues are reported as warnings. */
  severity?: 'error' | 'warning';
}

/**
 * Context object provided to linter plugin hooks.
 */
export interface LintPluginContext {
  /** The fully resolved i18next-cli configuration. */
  config: I18nextToolkitConfig;

  /** The logger instance used by the linter run. */
  logger: Logger;
}

/**
 * Context object provided to instrument plugin hooks.
 */
export interface InstrumentPluginContext {
  /** The fully resolved i18next-cli configuration. */
  config: I18nextToolkitConfig;

  /** The logger instance used by the instrument run. */
  logger: Logger;
}

/**
 * Linter-specific plugin hooks.
 *
 * This interface is kept separate so lint capabilities can evolve
 * without coupling extractor hook definitions.
 */
export interface LinterPlugin {
  /** Unique name for the plugin */
  name: string;

  /**
   * Optional file-extension hint for lint-only hooks (optimization only).
   *
   * Examples: ['.vue'], ['vue', 'svelte']
   */
  lintExtensions?: string[];

  /**
   * Hook called once at the beginning of the linting process.
   * Use for initialization required by lint hooks.
   */
  lintSetup?: (context: LintPluginContext) => MaybePromise<void>;

  /**
   * Hook called for each source file before lint parsing.
   *
   * Return semantics in lint pipeline:
   * - string: use transformed code
   * - undefined: pass through unchanged
   * - null: skip linting this file entirely
   */
  lintOnLoad?: (code: string, filePath: string) => MaybePromise<string | null | undefined>;

  /**
   * Hook called after linting one file, allowing issue post-processing.
   *
   * Return semantics:
   * - LintIssue[]: replace issues for this file
   * - undefined: keep issues unchanged
   */
  lintOnResult?: (filePath: string, issues: LintIssue[]) => MaybePromise<LintIssue[] | undefined>;
}

/**
 * Instrumenter-specific plugin hooks.
 *
 * This interface is kept separate so instrument capabilities can evolve
 * without coupling linter or extractor hook definitions.
 */
export interface InstrumenterPlugin {
  /** Unique name for the plugin */
  name: string;

  /**
   * Optional file-extension hint for instrument hooks.
   * When set, instrument hooks are only invoked for files matching these extensions.
   *
   * Examples: ['.vue'], ['.svelte']
   */
  instrumentExtensions?: string[];

  /**
   * Hook called once at the beginning of the instrument process.
   * Use for initialization required by instrument hooks.
   */
  instrumentSetup?: (context: InstrumentPluginContext) => MaybePromise<void>;

  /**
   * Hook called for each source file before string detection.
   *
   * Return semantics:
   * - string: use transformed code for detection
   * - undefined: pass through unchanged
   * - null: skip instrumenting this file entirely
   */
  instrumentOnLoad?: (code: string, filePath: string) => MaybePromise<string | null | undefined>;

  /**
   * Hook called after candidate detection for one file, allowing
   * post-processing of candidate strings.
   *
   * Return semantics:
   * - CandidateString[]: replace candidates for this file
   * - undefined: keep candidates unchanged
   */
  instrumentOnResult?: (filePath: string, candidates: CandidateString[]) => MaybePromise<CandidateString[] | undefined>;
}

/**
 * Plugin interface for extending the i18next toolkit functionality.
 * Plugins can hook into various stages of the extraction process.
 *
 * @example
 * ```typescript
 * const myPlugin = (): Plugin => ({
 *   name: 'my-custom-plugin',
 *
 *   setup: async () => {
 *     console.log('Plugin initialized')
 *   },
 *
 *   onLoad: (code, filePath) => {
 *     // Transform code before parsing
 *     return code.replace(/OLD_PATTERN/g, 'NEW_PATTERN')
 *   },
 *
 *   onVisitNode: (node, context) => {
 *     if (node.type === 'CallExpression') {
 *       // Custom extraction logic
 *       context.addKey({ key: 'custom.key', defaultValue: 'Custom Value' })
 *     }
 *   },
 *
 *   onEnd: async (allKeys) => {
 *     console.log(`Found ${allKeys.size} total keys`)
 *   }
 * })
 * ```
 */
export interface Plugin extends LinterPlugin, InstrumenterPlugin {
  /** Unique name for the plugin */
  name: string;

  /**
   * Custom function to extract keys from an AST expression. Useful
   * for plugins that need to extract key patterns from `t(..., options)`
   * or `<Trans i18nKey={...} />`.
   *
   * @param expression - An expression to extract keys from
   * @param config - The i18next toolkit configuration object
   * @param logger - Logger instance for output
   *
   * @returns An array of extracted keys
   */
  extractKeysFromExpression?: (expression: Expression, config: Omit<I18nextToolkitConfig, 'plugins'>, logger: Logger) => string[];

  /**
   * Custom function to extract context from an AST expression. Useful
   * for plugins that need to extract context patterns from `t('key', { context: ... })`
   * or `<Trans i18nKey="key" context={...} />`.
   *
   * @param expression - An expression to extract context from
   * @param config - The i18next toolkit configuration object
   * @param logger - Logger instance for output
   *
   * @returns An array of extracted context values
   */
  extractContextFromExpression?: (expression: Expression, config: Omit<I18nextToolkitConfig, 'plugins'>, logger: Logger) => string[];

  /**
   * Hook called once at the beginning of each extraction run (`extract`, every `--watch` re-run, `status`).
   * Receives the plugin context, so a plugin can read the i18next-cli config instead of taking the same options again.
   * Use for initialization tasks like setting up resources or validating configuration.
   */
  setup?: (context: PluginContext) => MaybePromise<void>;

  /**
   * Hook called for each source file before it's parsed.
   * Allows transformation of source code before AST generation.
   *
   * @param code - The source code content
   * @param path - The file path being processed
   * @returns The transformed code (or undefined to keep original)
   */
  onLoad?: (code: string, path: string) => MaybePromise<string | undefined>;

  /**
   * Hook called for each AST node during traversal.
   * Enables custom extraction logic by examining syntax nodes.
   *
   * @param node - The current AST node being visited
   * @param context - Context object with helper methods
   */
  onVisitNode?: (node: Node, context: PluginContext) => void;

  /**
   * Hook called synchronously for every translation key submitted to the extractor,
   * including duplicates, before the deduplication decision is made.
   * Receives a frozen, fully-normalized ExtractedKey snapshot (namespace resolved,
   * defaultValue guaranteed non-null). The hook is purely observational — returning
   * void — and does not alter what is stored.
   *
   * @param key - A frozen snapshot of the extracted key
   */
  onKeySubmitted?: (key: Readonly<ExtractedKey>) => void;

  /**
   * Hook called after all files have been processed.
   * Useful for post-processing, validation, or reporting.
   *
   * @param keys - Final map of all extracted keys
   */
  onEnd?: (keys: ExtractedKeysMap) => MaybePromise<void>;

  /**
   * Hook called after all files have been processed and translation files have been generated.
   * Useful for post-processing, validation, or reporting based on the final results.
   *
   * Also called on a dry run, where no translation file was written.
   *
   * @param results - Array of translation results with update status and content.
   * @param config - The i18next toolkit configuration object.
   * @param options - `isDryRun` is true for `extract --dry-run` and `runExtractor(config, { isDryRun: true })`;
   *   a plugin that writes files should skip that then.
   */
  afterSync?: (results: TranslationResult[], config: I18nextToolkitConfig, options: { isDryRun: boolean }) => MaybePromise<void>;
}

/**
 * Represents an extracted translation key with its metadata.
 * Contains all information needed to generate translation files.
 *
 * @example
 * ```typescript
 * const extractedKey: ExtractedKey = {
 *   key: 'user.profile.name',
 *   defaultValue: 'Full Name',
 *   ns: 'common',
 *   hasCount: false
 * }
 * ```
 */
export interface ExtractedKey {
  /** The translation key (may be nested with separators) */
  key: string;

  /** Default value to use in the primary language */
  defaultValue?: string;

  /** Origin of the default text, independent of plural translation overwrite policy. */
  defaultValueSource?: 'explicit' | 'inferred' | 'fallback';

  /** Namespace this key belongs to */
  ns?: string | false;

  /**
   * Whether the namespace was implicit (i.e. no explicit ns on the source).
   * When true and config.extract.defaultNS === false the key should be treated
   * as "no namespace" for output generation (top-level file).
   */
  nsIsImplicit?: boolean;

  /** Whether this key is used with pluralization (count parameter) */
  hasCount?: boolean;

  /** Whether this key is used with ordinal pluralization */
  isOrdinal?: boolean;

  /** AST node for options object, used for advanced plural handling in Trans */
  optionsNode?: ObjectExpression;

  /** hold the raw context expression from the AST */
  contextExpression?: Expression;

  /** Whether defaults can overwrite existing plural translations; count-interpolated shorthand defaults may leave this false. */
  explicitDefault?: boolean;

  /** True when the extractor returned an already-expanded plural form (e.g. "key_one") */
  isExpandedPlural?: boolean

  /** Source locations where this key was found (optional, populated by plugins) */
  locations?: Array<{
    file: string
    line?: number
    column?: number
  }>

  /**
   * The base key (without context/plural suffixes) when this key accepts context.
   * For example, if the key is 'friend_male' and it has context, this would be 'friend'.
   * This is used to preserve all context variants in translation files.
   * Empty/undefined if the key doesn't use context.
   */
  keyAcceptingContext?: string;
  /** For a context variant (`friend_male`, `friend_male_one`): the key it was generated from (`friend`). */
  contextBaseKey?: string;

  /**
   * Whether the namespace was derived from splitting the key by nsSeparator.
   * When true, the natural language heuristic may rejoin the namespace and key
   * if the namespace looks like natural language (contains spaces, etc.).
   * When false/undefined, the namespace was explicitly provided (via options,
   * useTranslation scope, etc.) and should not be subject to the heuristic.
   */
  nsFromKeySplit?: boolean;

  /** Registered for a `$t()` reference inside another call's key or default value, not for that call's own key */
  nested?: boolean;
}

/**
 * Result of processing translation files for a specific locale and namespace.
 * Contains the generated translations and metadata about changes.
 *
 * @example
 * ```typescript
 * const result: TranslationResult = {
 *   path: '/project/locales/en/common.json',
 *   updated: true,
 *   newTranslations: { button: { save: 'Save', cancel: 'Cancel' } },
 *   existingTranslations: { button: { save: 'Save' } }
 * }
 * ```
 */
export interface TranslationResult {
  /** Full file system path where the translation file will be written */
  path: string;

  /** The locale this result belongs to (e.g. 'en', 'fr') */
  locale: string;

  /** The namespace for this result, or undefined for merged single-file output */
  namespace?: string;

  /** Whether the file content changed and needs to be written */
  updated: boolean;

  /** The new translation object to be written to the file */
  newTranslations: Record<string, any>;

  /** The existing translation object that was read from the file */
  existingTranslations: Record<string, any>;
}

/**
 * Logger interface for consistent output formatting across the toolkit.
 * Implementations can customize how messages are displayed or stored.
 *
 * @example
 * ```typescript
 * class FileLogger implements Logger {
 *   info(message: string) { fs.appendFileSync('info.log', message) }
 *   warn(message: string) { fs.appendFileSync('warn.log', message) }
 *   error(message: string) { fs.appendFileSync('error.log', message) }
 * }
 * ```
 */
export interface Logger {
  /**
   * Logs an informational message.
   * @param message - The message to log
   */
  info(message: string): void;

  /**
   * Logs a warning message.
   * @param message - The warning message to log
   */
  warn(message: string, more?: any): void;

  /**
   * Logs an error message.
   * @param message - The error message to log
   */
  error(message: string | any): void;
}

/**
 * Context object provided to plugins during AST traversal.
 * Provides helper methods for plugins to interact with the extraction process.
 *
 * @example
 * ```typescript
 * // Inside a plugin's onVisitNode hook:
 * onVisitNode(node, context) {
 *   if (isCustomTranslationCall(node)) {
 *     context.addKey({
 *       key: extractKeyFromNode(node),
 *       defaultValue: extractDefaultFromNode(node),
 *       ns: 'custom'
 *     })
 *   }
 * }
 * ```
 */
export interface PluginContext {
  /**
   * Adds a translation key to the extraction results.
   * Keys are automatically deduplicated by their namespace:key combination.
   *
   * @param keyInfo - The extracted key information
   */
  addKey: (keyInfo: ExtractedKey) => void;

  /** The fully resolved i18next-cli configuration. */
  config: I18nextToolkitConfig;

  /** The shared logger instance. */
  logger: Logger;

  /**
   * Retrieves variable information from the current scope chain.
   * Searches from the innermost scope outwards.
   * @param name - The variable name to look up (e.g., 't').
   * @returns Scope information if found, otherwise undefined.
   */
  getVarFromScope: (name: string) => ScopeInfo | undefined;

  /**
   * Injects or overrides variable scope information in the innermost active scope.
   *
   * Use this inside an `onVisitNode` hook to teach the extractor about translation
   * functions whose namespace or key prefix cannot be determined by static analysis
   * alone — for example, when the namespace is derived from an external constant,
   * a config file, or a naming convention that the built-in resolver does not cover.
   *
   * The injected scope will be picked up by subsequent `t()` call resolution for
   * any variable matching `name` in the current scope chain, exactly as if the
   * extractor had found it through a `useTranslation` or `getFixedT` call.
   *
   * @param name - The variable name to register (e.g., `'t'`, `'myT'`).
   * @param info - The scope information to associate: `defaultNs` and/or `keyPrefix`.
   *
   * @example
   * ```typescript
   * // Plugin that resolves namespace from a well-known module-level constant
   * onVisitNode(node, context) {
   *   if (node.type === 'VariableDeclarator' && isMyHookCall(node)) {
   *     context.setVarInScope('t', {
   *       defaultNs: 'users',
   *       keyPrefix: 'login',
   *     })
   *   }
   * }
   * ```
   */
  setVarInScope: (name: string, info: ScopeInfo) => void
}

/**
 * Represents variable scope information tracked during AST traversal.
 * Used to maintain context about translation functions and their configuration.
 */
export interface ScopeInfo {
  /** Default namespace for translation calls in this scope */
  defaultNs?: string;
  /**
   * Full namespace list when the hook was called with an array
   * (e.g. `useTranslation(['nsA', 'nsB'])`).
   *
   * Mirrors the runtime selector rule from i18next v25.8.19: when a selector
   * path's first segment matches a secondary namespace in this list, the
   * extractor rewrites the key to `ns:rest` so it routes to the right file.
   * `defaultNs` is the primary (`namespaces[0]`); subsequent entries are
   * "secondary" and eligible for the rewrite.
   */
  namespaces?: string[];
  /**
   * Primary namespaces of the other branches when the hook's ns argument is a
   * conditional (e.g. `useTranslation(cond ? 'a' : 'b')` → `defaultNs: 'a'`,
   * `altNs: ['b']`). Keys falling back to `defaultNs` are emitted into these too.
   */
  altNs?: string[];
  /** Key prefix to prepend to all translation keys in this scope */
  keyPrefix?: string;
}

/**
 * Configuration for useTranslation hook patterns.
 * Defines how to extract namespace and key prefix information from hook calls.
 *
 * @example
 * ```typescript
 * // For: const { t } = useTranslation('common', { keyPrefix: 'user' })
 * const config: UseTranslationHookConfig = {
 *   name: 'useTranslation',
 *   nsArg: 0,      // namespace is first argument
 *   keyPrefixArg: 1 // keyPrefix is in second argument (options object)
 * }
 * ```
 */
export interface UseTranslationHookConfig {
  /** The name of the hook function (e.g., 'useTranslation', 'getT') */
  name: string;
  /** Zero-based index of the argument containing the namespace */
  nsArg: number;
  /** Zero-based index of the argument containing options with keyPrefix */
  keyPrefixArg: number;
}

/**
 * Optional hooks for customizing AST visitor behavior during extraction.
 * Allows plugins and external code to extend the visitor's capabilities.
 *
 * @example
 * ```typescript
 * const hooks: ASTVisitorHooks = {
 *   onBeforeVisitNode: (node) => {
 *     console.log(`Visiting ${node.type}`)
 *   },
 *
 *   resolvePossibleKeyStringValues: (expression) => {
 *     // Custom logic to extract keys from complex expressions
 *     if (isCustomKeyExpression(expression)) {
 *       return ['custom.key.1', 'custom.key.2']
 *     }
 *     return []
 *   }
 * }
 * ```
 */
export interface ASTVisitorHooks {
  /**
   * Called before visiting each AST node during traversal.
   * Useful for logging, debugging, or pre-processing nodes.
   *
   * @param node - The AST node about to be visited
   */
  onBeforeVisitNode?: (node: Node) => void

  /**
   * Called after visiting each AST node during traversal.
   * Useful for cleanup, post-processing, or collecting statistics.
   *
   * @param node - The AST node that was just visited
   */
  onAfterVisitNode?: (node: Node) => void

  /**
   * Custom resolver for extracting context values from expressions.
   * Supplements the built-in expression resolution with plugin-specific logic.
   *
   * @param expression - The expression to extract context from
   * @param returnEmptyStrings - Whether to include empty strings in results
   * @returns Array of possible context string values
   */
  resolvePossibleContextStringValues?: (expression: Expression, returnEmptyStrings?: boolean) => string[]

  /**
   * Custom resolver for extracting translation keys from expressions.
   * Supplements the built-in expression resolution with plugin-specific logic.
   *
   * @param expression - The expression to extract keys from
   * @param returnEmptyStrings - Whether to include empty strings in results
   * @returns Array of possible translation key values
   */
  resolvePossibleKeyStringValues?: (expression: Expression, returnEmptyStrings?: boolean) => string[]
}

/**
 * Map of extracted translation keys with their metadata.
 * Used in plugin hooks like `onEnd` to access all extracted keys.
 *
 * @example
 * ```typescript
 * const myPlugin = (): Plugin => ({
 *   name: 'my-plugin',
 *   async onEnd(keys: ExtractedKeysMap) {
 *     console.log(`Found ${keys.size} keys`)
 *     for (const [uniqueKey, extractedKey] of keys.entries()) {
 *       // Process each key
 *     }
 *   }
 * })
 * ```
 */
export type ExtractedKeysMap = Map<string, ExtractedKey>

export interface RenameKeyResult {
  success: boolean
  sourceFiles: Array<{ path: string; changes: number }>
  translationFiles: Array<{ path: string; updated: boolean }>
  conflicts?: string[]
  error?: string
}

/**
 * Options for the instrument command
 */
export interface InstrumenterOptions {
  isDryRun?: boolean
  isInteractive?: boolean
  namespace?: string
  quiet?: boolean
}

/** A module-level object property whose value a getter reads when it is used: `label: 'Projects'`. */
export interface GetterProperty {
  /** Where its key starts, its colon stands, its value starts and ends */
  keyStart: number
  colon: number
  valueStart: number
  valueEnd: number
  /** Its key as written (`label`, `'error.x'`, `100`) */
  key: string
}

/**
 * Represents a candidate string found in source code for instrumentation
 */
export interface CandidateString {
  /**
   * The string content
   */
  content: string

  /**
   * Confidence score (0-1) indicating likelihood this should be translated
   */
  confidence: number

  /**
   * Byte offset in the source file (from normalizeASTSpans)
   */
  offset: number

  /**
   * End byte offset in the source file
   */
  endOffset: number

  /**
   * Type of transformation needed
   */
  type: 'string-literal' | 'jsx-text' | 'jsx-attribute' | 'jsx-mixed' | 'template-literal'

  /**
   * File path where candidate was found
   */
  file: string

  /**
   * Line number (1-based)
   */
  line: number

  /**
   * Column number (0-based)
   */
  column: number

  /**
   * Optional key to use (if provided by user or generated)
   */
  key?: string

  /**
   * For JSX, the JSXElement node information
   */
  jsxNode?: {
    selfClosing: boolean
    openingTagEnd: number
    closingTagStart: number
  }

  /**
   * Reason for skipping (if candidate was filtered out)
   */
  skipReason?: string

  /**
   * Name of the enclosing React function component, if any.
   * When set, the candidate will use t() instead of i18next.t()
   * and a useTranslation() hook will be injected into the component.
   */
  insideComponent?: string
  /** Text at module scope that becomes a getter's value, read when it is used (`get label () { return … }`) */
  getter?: GetterProperty

  /**
   * Interpolation variables for template literals with expressions or merged
   * JSX text-plus-expression runs.  When present the replacement will use
   * i18next interpolation syntax (`{{name}}`) and pass a variables object.
   */
  interpolations?: Array<{
    /** Variable name used in the i18next interpolation string */
    name: string
    /** Source-code expression (e.g. `count`, `profile.name`) */
    expression: string
    /** Texts in the value itself, a fallback or a branch (`name || 'items'`): offsets in `expression`, and their keys */
    texts?: Array<{ start: number, end: number, value: string, key?: string }>
  }>

  /**
   * A text with one optional part (`` `uses AI tokens${left ? `, ${left} left` : ''}` ``): `content` holds the part,
   * this the text without it; `test` (source) picks one, `mainWhen` says for which result of it `content` applies.
   */
  alternative?: {
    content: string
    interpolations?: CandidateString['interpolations']
    test: string
    mainWhen: boolean
    key?: string
  }

  /**
   * For `jsx-mixed` candidates: the translation value with indexed tags
   * (e.g. `Click <1>here</1> to accept`).  Used by `writeExtractedKeys` for
   * the JSON output instead of `content`.
   */
  transValue?: string

  /**
   * Plural forms detected from a conditional (ternary) pattern.
   * When present the transformer emits `t(key, { count: expr })` and the
   * JSON writer creates `key_zero`, `key_one` and `key_other` entries.
   */
  pluralForms?: {
    /** Source expression used as `count` (e.g. `activeTasks`) */
    countExpression: string
    /** Text for the zero case (may be undefined when only one/other detected) */
    zero?: string
    /** Text for the singular case */
    one?: string
    /** Text for the plural ("other") case; uses `{{count}}` for the variable */
    other: string
  }

  /** The imported plural helper this candidate's call replaces (`plural(n, '# key', '# keys')` → `plural`) */
  pluralHelper?: string
}

/**
 * Result of a file transformation during instrumentation
 */
export interface TransformResult {
  /**
   * Whether the file was modified
   */
  modified: boolean

  /**
   * The new file content after transformation
   */
  newContent?: string

  /**
   * Unified diff showing what changed
   */
  diff?: string

  /**
   * Errors that occurred during transformation
   */
  errors: string[]

  /**
   * Warnings about potential runtime issues (e.g. i18next.t() in React files)
   */
  warnings: string[]

  /**
   * Number of strings transformed
   */
  transformCount: number

  /**
   * Number of language-change sites instrumented
   */
  languageChangeCount: number

  /**
   * Injections made (imports, hooks)
   */
  injections: {
    importAdded?: boolean
    hookInjected?: boolean
  }
}

/**
 * Instrumentation result for a single file
 */
export interface FileInstrumentationResult {
  file: string
  candidates: CandidateString[]
  result: TransformResult
  /** Where `changeLanguage()` goes next to a call that sets the user's language */
  languageChangeSites?: LanguageChangeSite[]
}

/**
 * Overall instrumentation results
 */
export interface InstrumentationResults {
  files: FileInstrumentationResult[]
  totalCandidates: number
  totalTransformed: number
  totalSkipped: number
  totalLanguageChanges: number
  extractedKeys: Map<string, { namespace?: string | false; defaultValue: string }>
}

/**
 * Represents a detected React function component boundary in source code.
 * Used to determine where to inject useTranslation() hooks.
 */
export interface ComponentBoundary {
  /** Component function name (e.g. 'Greeting', 'Dashboard') */
  name: string
  /** Byte offset of the opening { of the function body */
  bodyStart: number
  /** Byte offset of the closing } of the function body */
  bodyEnd: number
  /** Whether the component has a `t` already (a parameter, or `const { t } = useTranslation()` in its body) */
  hasUseTranslation: boolean
  /** The body is an expression (`() => <p>…</p>`): bodyStart/bodyEnd span it, and it becomes a block for the hook */
  expressionBody?: boolean
  /** Its `t` is something other than a translation function (`const [t, setT] = useState(0)`) */
  ownT?: boolean
  /** Where the function starts (`function`, the arrow's parameters): a Server Component gets `async ` there */
  start?: number
  /** The function is `async` already */
  isAsync?: boolean
  /** The function is the argument of a call (`memo(…)`, `forwardRef(…)`), which cannot take an async one */
  wrapped?: boolean
  /** It takes an `i18n` parameter (a prop), which a <Trans> without React context can be given */
  i18nParam?: boolean
  /**
   * The translation hook it calls (`const { i18n } = useTranslation('ns')`): where that statement starts, the names
   * it takes, and where more go (`t` before the first property, others after the last), so `t` and `i18n` come from
   * that call
   */
  hookPattern?: { statement: number, first: number, last: number, names: string[] }
  /** The span of its return type (`: JSX.Element`), which becomes `Promise<…>` when it becomes async */
  returnType?: { start: number, end: number }
  /**
   * `export const metadata = {…}` of a Server Component file, which becomes `generateMetadata()`: the span of
   * `const metadata: Metadata = ` (from `const` to the object) and its type
   */
  metadataHead?: { start: number, end: number, type?: string }
}

/**
 * Represents a detected language-change call site in source code.
 * The instrumenter injects `i18n.changeLanguage(expr)` alongside the
 * existing application-level language setter.
 */
export interface LanguageChangeSite {
  /**
   * The source-code expression that represents the chosen language code.
   * Example: `lang.code`, `lng`, `selectedLocale`.
   */
  languageExpression: string

  /**
   * Byte offset where the injection should happen.
   * This is the start of the call expression that sets the language.
   */
  callStart: number

  /**
   * End byte offset of the call expression.
   */
  callEnd: number

  /**
   * Name of the enclosing React component, if any.
   * When set, `i18n` from useTranslation() hook will be used;
   * otherwise `i18next.changeLanguage()` is used directly.
   */
  insideComponent?: string

  /** 1-based line number */
  line: number
  /** 0-based column */
  column: number
}

/**
 * Result of scanning a file for candidates and component boundaries.
 */
export interface FileScanResult {
  candidates: CandidateString[]
  components: ComponentBoundary[]
  /** Detected language-change call sites */
  languageChangeSites: LanguageChangeSite[]
  /** Number of candidates dropped because they live at module scope */
  moduleScopeSkipped: number
  /** Number of candidates dropped because their component declares a `t` of its own */
  ownTSkipped?: number
  /** The file's import declarations, from its AST */
  imports?: ImportDeclarationSpan[]
  /** The file's `useMemo`/`useCallback` calls with a dependency array */
  memoHooks?: MemoHookSpan[]
  /** The imported plural helpers the candidates call: their import goes once no call is left */
  pluralHelperImports?: PluralHelperImport[]
  /** Candidates dropped for a reason the summary names (`message`), with how many */
  dropped?: Array<{ message: string, count: number, lines?: number[] }>
  /** It imports or re-exports i18next, react-i18next or next-i18next (undefined when it did not parse) */
  importsI18next?: boolean
  /** Lines of calls of a React state setter that a language-change site would otherwise have been */
  stateSetterLines?: number[]
  /** Lines of the module-scope candidates it dropped */
  moduleScopeLines?: number[]
}

/** An imported plural helper: how often the file names it, and the text that imports it. */
export interface PluralHelperImport {
  name: string
  /** Identifiers with its name besides the import itself (calls, and any other mention) */
  references: number
  /** The range to remove: its specifier with one comma, or the whole declaration line when it is the only one */
  removeStart: number
  removeEnd: number
}

/**
 * A `useMemo(() => …, [deps])` or `useCallback(…, [deps])` call: where its callback stands, and where `t`
 * goes into its dependencies when the callback gets a `t()` call.
 */
export interface MemoHookSpan {
  callbackStart: number
  callbackEnd: number
  /** Where `t` is inserted: after the last dependency, or inside the empty `[]` */
  insertAt: number
  /** The array has dependencies already (`, t`) or is empty (`t`) */
  hasDeps: boolean
  /** `t` is a dependency already */
  hasT: boolean
}

/** An import declaration of a source file: the module it imports and where it stands. */
export interface ImportDeclarationSpan {
  source: string
  start: number
  end: number
  /** The names it binds (`import i18n, { useTranslation as useT } from …` → `i18n`, `useT`) */
  locals?: string[]
}

/**
 * Custom scorer function for the instrument command.
 * Allows overriding the built-in heuristic with domain-specific logic.
 *
 * @param content - The string content being evaluated
 * @param context - Contextual information about the string's location
 * @returns A confidence score (0-1), `null` to skip the candidate, or `undefined` to use the built-in heuristic
 */
export type CustomCandidateScorer = (
  content: string,
  context: {
    file: string
    offset: number
    code: string
    beforeContext: string
    afterContext: string
  }
) => number | null | undefined
