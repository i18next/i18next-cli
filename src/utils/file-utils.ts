import { mkdir, readFile, writeFile, access } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, relative, resolve, normalize, sep } from 'node:path'
import { glob } from 'glob'
import { minimatch } from 'minimatch'
import { createJiti } from 'jiti'
import type { I18nextToolkitConfig } from '../types.js'
import { getJitiAliases } from '../config.js'
import { JsonParser, JsonObjectNode } from '@croct/json5-parser'
import yaml from 'yaml'

/**
 * Thrown when an existing translation file in a structured data format
 * (JSON/JSON5/YAML) exists on disk but cannot be parsed. Callers should treat
 * this as fatal rather than as an empty/missing file, since overwriting an
 * unparseable file would silently destroy its contents (e.g. a merge conflict
 * marker accidentally committed into an en.json).
 */
export class ParseTranslationFileError extends Error {
  constructor (public readonly filePath: string, public readonly cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super(`Could not parse translation file ${filePath}: ${detail}`)
    this.name = 'ParseTranslationFileError'
  }
}

/**
 * Ensures that the directory for a given file path exists.
 * Creates all necessary parent directories recursively if they don't exist.
 *
 * @param filePath - The file path for which to ensure the directory exists
 *
 * @example
 * ```typescript
 * await ensureDirectoryExists('/path/to/nested/file.json')
 * // Creates /path/to/nested/ directory if it doesn't exist
 * ```
 */
export async function ensureDirectoryExists (filePath: string): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
}

/**
 * Reads a file asynchronously and returns its content as a UTF-8 string.
 *
 * @param filePath - The path to the file to read
 * @returns Promise resolving to the file content as a string
 *
 * @example
 * ```typescript
 * const content = await readFileAsync('./config.json')
 * const config = JSON.parse(content)
 * ```
 */
export async function readFileAsync (filePath: string): Promise<string> {
  return await readFile(filePath, 'utf-8')
}

async function readPackageJson (dir: string): Promise<Record<string, any> | null> {
  try {
    return JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf-8'))
  } catch {
    return null
  }
}

const depsOf = (pkg: Record<string, any> | null): Record<string, string> =>
  ({ ...pkg?.peerDependencies, ...pkg?.devDependencies, ...pkg?.dependencies })

/** A workspace root's package globs: npm/yarn `workspaces` (array or `{ packages }`), or `pnpm-workspace.yaml`. */
async function workspaceGlobs (dir: string, pkg: Record<string, any> | null): Promise<string[] | null> {
  const workspaces = pkg?.workspaces
  if (Array.isArray(workspaces)) return workspaces
  if (Array.isArray(workspaces?.packages)) return workspaces.packages
  try {
    const packages = yaml.parse(await readFile(resolve(dir, 'pnpm-workspace.yaml'), 'utf-8'))?.packages
    return Array.isArray(packages) ? packages : []
  } catch {
    return null
  }
}

/**
 * A workspace's root (npm/yarn `workspaces`, `pnpm-workspace.yaml`) with packages: its own code is no app's. A
 * `pnpm-workspace.yaml` that only holds settings (`onlyBuiltDependencies`) is a single app's.
 */
export async function isWorkspaceRoot (cwd: string = process.cwd()): Promise<boolean> {
  return ((await workspaceGlobs(cwd, await readPackageJson(cwd)))?.length ?? 0) > 0
}

/**
 * The project's declared packages: `dependencies`, `devDependencies` and `peerDependencies` of the
 * `package.json` in `cwd`, plus, for a package of a workspace (npm/yarn `workspaces` or
 * `pnpm-workspace.yaml`), the ones of the workspace root, where shared packages such as `react` are often
 * declared only once. The nearer package wins; a folder the root's globs do not list gets nothing from it.
 */
export async function readProjectDeps (cwd: string = process.cwd()): Promise<Record<string, string>> {
  const own = await readPackageJson(cwd)
  const deps = depsOf(own)
  if (own?.workspaces) return deps
  for (let dir = dirname(resolve(cwd)); dir !== dirname(dir); dir = dirname(dir)) {
    const pkg = await readPackageJson(dir)
    const globs = await workspaceGlobs(dir, pkg)
    if (!globs) continue
    const member = relative(dir, resolve(cwd)).split(sep).join('/')
    const isMember = globs.some(g => !g.startsWith('!') && minimatch(member, g.replace(/^\.\//, '').replace(/\/$/, '')))
    return isMember ? { ...depsOf(pkg), ...deps } : deps
  }
  return deps
}

/**
 * Writes data to a file asynchronously.
 *
 * @param filePath - The path where to write the file
 * @param data - The string data to write to the file
 *
 * @example
 * ```typescript
 * const jsonData = JSON.stringify({ key: 'value' }, null, 2)
 * await writeFileAsync('./output.json', jsonData)
 * ```
 */
export async function writeFileAsync (filePath: string, data: string): Promise<void> {
  await writeFile(filePath, data)
}

/**
 * The namespace as it goes into an output path. It comes from the scanned source code (`t('ns:key')`,
 * `useTranslation('ns')`), so it must stay inside the folder the template puts it in: a leading `/` or `\` is
 * dropped (after a folder it collapses anyway: `locales/en//widgets/form.json`), and an empty namespace, a segment
 * of dots (`.`, `..`, also with trailing dots or spaces, which Windows trims) or a drive letter (`C:`) is refused.
 * Subfolders stay allowed (`features/auth`).
 */
function namespaceForPath (namespace: string): string {
  const relativeNamespace = namespace.replace(/^[\\/]+/, '')
  if (relativeNamespace === '' || /^[a-zA-Z]:/.test(relativeNamespace) || relativeNamespace.split(/[\\/]/).some(segment => /^\.[. ]*$/.test(segment))) {
    throw new Error(`Invalid namespace "${namespace}": a namespace cannot be empty or contain "." or ".." path segments or a drive letter, as its translation file would be read and written outside the output folder.`)
  }
  return relativeNamespace
}

/**
 * Resolve an output template (string or function) into an actual path string.
 *
 * - If `outputTemplate` is a function, call it with (language, namespace)
 * - If it's a string, replace placeholders:
 *    - {{language}} or {{lng}} -> language
 *    - {{namespace}} -> namespace (or removed if namespace is undefined)
 * - Normalizes duplicate slashes and returns a platform-correct path.
 * - The namespace goes in through `namespaceForPath`, which throws for one that would leave its folder.
 */
export function getOutputPath (
  outputTemplate: string | ((language: string, namespace?: string) => string) | undefined,
  language: string,
  namespace?: string
): string {
  if (!outputTemplate) {
    // Fallback to a sensible default
    return normalize(`locales/${language}/${namespace == null ? 'translation' : namespaceForPath(namespace)}.json`)
  }

  if (typeof outputTemplate === 'function') {
    const pathNamespace = namespace == null ? namespace : namespaceForPath(namespace)
    try {
      const result = String(outputTemplate(language, pathNamespace))
      return normalize(result.replace(/\/\/+/g, '/'))
    } catch {
      // If user function throws, fallback to default path
      return normalize(`locales/${language}/${pathNamespace ?? 'translation'}.json`)
    }
  }

  // It's a string template; the replacements are functions, so a `$` in a value is not a replacement pattern
  let out = String(outputTemplate)
  out = out.replace(/\{\{language\}\}|\{\{lng\}\}/g, () => language)

  if (namespace !== undefined && namespace !== null) {
    if (out.includes('{{namespace}}')) {
      const pathNamespace = namespaceForPath(namespace)
      out = out.replace(/\{\{namespace\}\}/g, () => pathNamespace)
    }
  } else {
    // remove any occurrences of /{{namespace}} or {{namespace}} (keeping surrounding slashes tidy)
    out = out.replace(/\/?\{\{namespace\}\}/g, '')
  }

  // collapse duplicate slashes and normalize to platform-specific separators
  out = out.replace(/\/\/+/g, '/')
  return normalize(out)
}

/**
 * The namespace of a file found with `getOutputPath(outputTemplate, language, '*')`: the part of its path
 * where the template has the namespace, so `locales/{{namespace}}/{{language}}.json` works like
 * `locales/{{language}}/{{namespace}}.json`. Falls back to the file name without its extension.
 */
export function getNamespaceFromOutputPath (
  outputTemplate: Parameters<typeof getOutputPath>[0],
  language: string,
  filePath: string
): string {
  const marker = '\u0000'
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // compare absolute paths: glob returns relative or absolute paths depending on the pattern
  const [first, ...rest] = resolve(getOutputPath(outputTemplate, language, marker)).replace(/\\/g, '/').split(marker)
  // a namespace that appears more than once in the template must be the same each time;
  // case-insensitive like glob on macOS and Windows
  const match = rest.length > 0 && new RegExp(`^${escape(first)}([^/]+)${rest.map(escape).join('\\1')}$`, 'i').exec(resolve(filePath).replace(/\\/g, '/'))
  return match ? match[1] : basename(filePath, extname(filePath))
}

/**
 * Converts a glob pattern to a regular expression: `*` matches any characters, everything else literally.
 */
export function globToRegex (glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${escaped.replace(/\*/g, '.*')}$`)
}

/**
 * Whether a namespace is listed in `extract.ignoreNamespaces`, whose entries may be glob patterns (`'dev.*'`).
 */
export function ignoredNamespaceMatcher (config: Pick<I18nextToolkitConfig, 'extract'>): (ns: string) => boolean {
  const patterns = (config.extract.ignoreNamespaces ?? []).map(globToRegex)
  return ns => patterns.some(re => re.test(ns))
}

/**
 * Dynamically loads a translation file, supporting .json, .js, and .ts formats.
 * @param filePath - The path to the translation file.
 * @returns The parsed content of the file, or null if not found or failed to parse.
 */
export async function loadTranslationFile (filePath: string): Promise<Record<string, any> | null> {
  const fullPath = resolve(process.cwd(), filePath)
  try {
    await access(fullPath)
  } catch {
    return null // File doesn't exist
  }

  const ext = extname(fullPath).toLowerCase()

  // Structured data formats (JSON/JSON5/YAML): the file exists (it passed the
  // access() check above) but could not be parsed. Treating this as `null` is
  // dangerous: callers coalesce it to an empty object and may overwrite the
  // existing file, silently destroying its contents (e.g. when a merge conflict
  // marker breaks an en.json that a watcher then re-extracts). Fail loudly so
  // the caller can stop instead of overwriting good data with nothing.
  if (ext === '.json5') {
    const content = await readFile(fullPath, 'utf-8')
    try {
      // Parse as a JSON5 object node
      const node = JsonParser.parse(content, JsonObjectNode)
      return node.toJSON()
    } catch (error) {
      throw new ParseTranslationFileError(filePath, error)
    }
  } else if (ext === '.yaml' || ext === '.yml') {
    const content = await readFile(fullPath, 'utf-8')
    try {
      return yaml.parse(content) as Record<string, any>
    } catch (error) {
      throw new ParseTranslationFileError(filePath, error)
    }
  } else if (ext === '.json') {
    const content = await readFile(fullPath, 'utf-8')
    try {
      return JSON.parse(content)
    } catch (error) {
      throw new ParseTranslationFileError(filePath, error)
    }
  } else if (ext === '.ts' || ext === '.js') {
    // .ts/.js resource files are loaded via jiti, which can fail for reasons
    // unrelated to corruption (e.g. a transitive import or a side-effectful
    // module). This path has been deliberately lenient since #59, so keep
    // degrading to `null` here rather than aborting the whole command.
    try {
      // Load TypeScript path aliases for proper module resolution
      const aliases = await getJitiAliases()

      const jiti = createJiti(process.cwd(), {
        alias: aliases,
        interopDefault: true,
      })

      const module = await jiti.import(fullPath, { default: true }) as unknown
      return module as Record<string, any> | null
    } catch (error) {
      console.warn(`Could not parse translation file ${filePath}:`, error)
      return null
    }
  }

  return null // Unsupported file type
}

// Helper to load raw JSON5 content for preservation
export async function loadRawJson5Content (filePath: string): Promise<string | null> {
  const fullPath = resolve(process.cwd(), filePath)
  try {
    await access(fullPath)
    return await readFile(fullPath, 'utf-8')
  } catch {
    return null
  }
}

/**
 * Serializes a translation object into a string based on the desired format.
 * For JSON5, preserves comments and formatting using JsonObjectNode.update().
 */
export function serializeTranslationFile (
  data: Record<string, any>,
  format: I18nextToolkitConfig['extract']['outputFormat'] = 'json',
  indentation: number | string = 2,
  rawContent?: string // Pass raw content for JSON5 preservation
): string {
  const jsonString = JSON.stringify(data, null, indentation)

  switch (format) {
    case 'json5': {
      if (rawContent) {
        // Parse the original JSON5 file, update it, and output as string
        const node = JsonParser.parse(rawContent, JsonObjectNode)
        node.update(data)
        return node.toString({ object: { indentationSize: Number(indentation) ?? 2 } })
      }
      // Fallback: create a new node by parsing the generated JSON string and output as string
      const node = JsonParser.parse(jsonString, JsonObjectNode)
      return node.toString({ object: { indentationSize: Number(indentation) ?? 2 } })
    }
    case 'yaml':
      return yaml.stringify(data, { indent: Number(indentation) || 2, lineWidth: 0 })
    case 'js':
    case 'js-esm':
      return `export default ${jsonString};\n`
    case 'js-cjs':
      return `module.exports = ${jsonString};\n`
    case 'ts':
      // Using `as const` provides better type inference for TypeScript users
      return `export default ${jsonString} as const;\n`
    case 'json':
    default:
      return `${jsonString}\n`
  }
}

/**
 * Infers the output format from the file path extension.
 * @param filePath - The path to the translation file
 * @param defaultFormat - The default format to return if no match (default: 'json')
 * @returns The inferred output format
 */
export function inferFormatFromPath (
  filePath: string,
  defaultFormat: I18nextToolkitConfig['extract']['outputFormat'] = 'json'
): NonNullable<I18nextToolkitConfig['extract']['outputFormat']> {
  if (filePath.endsWith('.json5')) return 'json5'
  if (filePath.endsWith('.yaml') || filePath.endsWith('.yml')) return 'yaml'
  if (filePath.endsWith('.ts')) return 'ts'
  if (filePath.endsWith('.js')) return 'js'
  if (filePath.endsWith('.json')) return 'json'
  return defaultFormat || 'json'
}

/**
 * Input patterns for `glob`, with an absolute Windows path (`C:\app\src\a.tsx`, `\\server\share\a.tsx`) in
 * forward slashes: glob reads a backslash as an escape and finds no file. Any other pattern stays as it is,
 * since `app/\[id\]/*.tsx` escapes on purpose.
 */
export function toGlobPatterns (patterns: string | string[]): string[] {
  return (Array.isArray(patterns) ? patterns : [patterns])
    .map(pattern => /^(?:[a-z]:\\|\\\\[^\\])/i.test(pattern) ? pattern.replace(/\\/g, '/') : pattern)
}

/**
 * Ignore patterns for the files that `input` finds. `glob` matches them against the path from the working directory,
 * where `**` stands for no `..`: for an input that leads out of it (`../../packages/ui/**`), a pattern like
 * `**\/dist/**` is repeated from each folder above, up to the highest one the input reaches.
 */
export function toGlobIgnore (input: string | string[], ignore: string[]): string[] {
  const levels = Math.max(0, ...toGlobPatterns(input).map(pattern => {
    const path = isAbsolute(pattern) ? relative(process.cwd(), pattern).replace(/\\/g, '/') : pattern
    return path.match(/(?:^|[/{,])\.\.(?=\/)/g)?.length ?? 0
  }))
  return ignore.flatMap(pattern => pattern.startsWith('**/')
    ? Array.from({ length: levels + 1 }, (_, level) => '../'.repeat(level) + pattern)
    : [pattern])
}

/**
 * The files of the `input` patterns, without those of `ignore` and without `node_modules` in any folder. A pattern that
 * names `node_modules` means it (`node_modules/@acme/ui/src/**`): for its files only `ignoreForNamed` applies instead.
 */
export async function findInputFiles (input: string | string[], ignore: string[] = [], ignoreForNamed: string[] = []): Promise<string[]> {
  const patterns = toGlobPatterns(input)
  // `!**\/node_modules/**` and `!(node_modules)/**` leave it out
  const isNamed = (pattern: string): boolean => !/^!(?!\()/.test(pattern) && pattern.replace(/!\([^)]*\)/g, '').includes('node_modules')
  const find = async (found: string[], defaults: string[]): Promise<string[]> => found.length === 0
    ? []
    // A directory named e.g. `abc.tsx` matches the input globs; reading it throws EISDIR
    : await glob(found, { ignore: toGlobIgnore(found, [...defaults, ...ignore].filter(Boolean)), cwd: process.cwd(), nodir: true })
  const files = await find(patterns.filter(p => !isNamed(p)), ['**/node_modules/**'])
  return [...new Set([...files, ...await find(patterns.filter(isNamed), ignoreForNamed)])]
}
