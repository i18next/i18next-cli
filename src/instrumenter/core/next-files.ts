import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { glob } from 'glob'
import { getTsConfigAliases } from '../../config.js'

/**
 * Where a file of a Next.js app renders, for next-i18next: `server` for Server Components (`await getT()`),
 * `client` for Client Components of the App Router (`useT()`), `pages` for the Pages Router (`useTranslation()`
 * from `next-i18next/pages`), `shared` for a file that Server and Client Components both import, `mixed` for one that
 * Server Components and the Pages Router both import, `unknown` for a file of an App Router app that no route imports
 * (as far as its imports resolve). `both` is a `shared` or `unknown` file where `useT()` works on either side
 * (see `hookWorksOnServer`); without it neither call works in those.
 */
export type NextFileKind = 'server' | 'client' | 'pages' | 'shared' | 'mixed' | 'unknown' | 'both'

/** A `'use client'` directive: the first statement, after comments only (each matched one way, or many take forever). */
const USE_CLIENT_RE = /^(?:\s|\/\/[^\n]*\n|\/\*[^*]*(?:\*(?!\/)[^*]*)*\*\/)*(['"])use client\1/

/** The module specifiers of a file's static, dynamic and `require` imports and its re-exports. */
const IMPORT_RE = /\bfrom\s*['"]([^'"\n]+)['"]|\bimport\s*\(?\s*['"]([^'"\n]+)['"]|\brequire\(\s*['"]([^'"\n]+)['"]\s*\)/g

const EXTENSIONS = ['', '.tsx', '.ts', '.jsx', '.js', '.mjs', '/index.tsx', '/index.ts', '/index.jsx', '/index.js']

/**
 * A file's absolute path with symbolic links resolved (`/var` is `/private/var` on macOS); one that does not exist
 * (yet) resolves under the project root's real path.
 */
export function realPath (file: string, cwd = process.cwd()): string {
  const abs = resolve(cwd, file)
  try {
    return realpathSync(abs)
  } catch {}
  try {
    return abs.startsWith(cwd + sep) ? realpathSync(cwd) + abs.slice(cwd.length) : abs
  } catch {
    return abs
  }
}

/** A file's path in the project, `/`-separated, without a leading `src/`: `app/page.tsx`, `pages/api/hello.js`. */
export function projectPath (file: string, cwd = process.cwd()): string {
  return relative(realPath(cwd, cwd), realPath(file, cwd)).split(sep).join('/').replace(/^src\//, '')
}

/** The directory a file lies in under the project root: `app` or `src/app` (App Router), `pages` or `src/pages`. */
function routerOf (file: string, cwd: string): 'app' | 'pages' | null {
  const top = projectPath(file, cwd).split('/')[0]
  return top === 'app' || top === 'pages' ? top : null
}

/**
 * Classifies the files of a Next.js app by the components that render them, from the import graph: a file under
 * `app/` is a Server Component unless it says `'use client'`; a `'use client'` file and all it imports are Client
 * Components; a file under `pages/` and all it imports render with the Pages Router. Imports resolve relative,
 * through the tsconfig `paths`, from the project root (a `baseUrl` import, `components/Card`) and with the `.js`
 * of an ESM import for a `.ts` file; only the given files count.
 *
 * @param contents - The files' contents by path (relative to `cwd` or absolute)
 * @returns The kind of each file and the files it imports, by the paths they were given with; a file nothing
 *          reaches is `unknown` (`pages` in an app without `app/`)
 */
export async function classifyNextFiles (contents: Map<string, string>, cwd = process.cwd()): Promise<{ kinds: Map<string, NextFileKind>, imports: Map<string, string[]> }> {
  const aliases = Object.entries(await getTsConfigAliases())
  // by real path: the tsconfig aliases are real paths, and an absolute input glob may name a link (`/var/…`)
  const byAbs = new Map([...contents.keys()].map(f => [realPath(f, cwd), f]))
  const root = realPath(cwd, cwd)
  const resolveImport = (from: string, spec: string): string | undefined => {
    const alias = aliases.find(([key]) => spec === key || spec.startsWith(key + '/'))
    const bases = spec.startsWith('.')
      ? [resolve(dirname(from), spec)]
      : alias ? [resolve(alias[1], `.${spec.slice(alias[0].length)}`)] : [resolve(root, spec), resolve(root, 'src', spec)]
    // resolve() again: an extension or `/index` joined to a Windows path
    return bases.flatMap(base => [base, base.replace(/\.(?:m?js|jsx)$/, '')])
      .flatMap(base => EXTENSIONS.map(ext => resolve(base + ext)))
      .find(path => byAbs.has(path))
  }

  const imports = new Map<string, string[]>()
  const useClient = new Set<string>()
  for (const [abs, file] of byAbs) {
    const code = contents.get(file)!
    if (USE_CLIENT_RE.test(code)) useClient.add(abs)
    imports.set(abs, [...code.matchAll(IMPORT_RE)]
      .map(m => resolveImport(abs, m[1] ?? m[2] ?? m[3]))
      .filter((path): path is string => !!path))
  }

  // Everything a set of files imports, transitively; a server walk stops at `'use client'`, the client boundary
  const reach = (seeds: string[], stopAtClient: boolean): Set<string> => {
    const seen = new Set<string>()
    const queue = [...seeds]
    while (queue.length) {
      const abs = queue.pop()!
      if (seen.has(abs) || (stopAtClient && useClient.has(abs))) continue
      seen.add(abs)
      queue.push(...imports.get(abs)!)
    }
    return seen
  }
  const all = [...byAbs.keys()]
  const server = reach(all.filter(abs => routerOf(abs, cwd) === 'app' && !useClient.has(abs)), true)
  const appClient = reach([...useClient].filter(abs => routerOf(abs, cwd) !== 'pages'), false)
  const pages = reach(all.filter(abs => routerOf(abs, cwd) === 'pages'), false)

  const hasApp = all.some(abs => routerOf(abs, cwd) === 'app')
  const kinds = new Map<string, NextFileKind>()
  for (const [abs, file] of byAbs) {
    // a file no route reaches may be rendered on either side, through an import that does not resolve
    const kind: NextFileKind = server.has(abs)
      ? (pages.has(abs) ? 'mixed' : appClient.has(abs) ? 'shared' : 'server')
      : appClient.has(abs) ? 'client' : pages.has(abs) || !hasApp ? 'pages' : 'unknown'
    kinds.set(file, kind)
  }
  return { kinds, imports: new Map([...imports].map(([abs, paths]) => [byAbs.get(abs)!, paths.map(path => byAbs.get(path)!)])) }
}

/** The installed next-i18next's version (hoisted ones included), else the lowest one its range in package.json allows. */
async function nextI18nextVersion (range: string | undefined, cwd: string): Promise<string | undefined> {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    try {
      return JSON.parse(await readFile(join(dir, 'node_modules', 'next-i18next', 'package.json'), 'utf-8')).version
    } catch {}
    if (dir === dirname(dir)) return range
  }
}

/**
 * Whether `useT()` works in a Server Component that is not async: with next-i18next 16.6 or later, and one config for
 * the app, set with `initServerI18next()`. With `createServerI18next()` it throws, or shows the texts of the app's one
 * config where another belongs. An app without next-i18next gets the latest version, and one without a server module
 * the one the setup guide shows.
 *
 * @param range - next-i18next's version range in package.json; one without a number (`latest`) counts as older
 * @param imported - The names the app's files import
 * @param usesGetT - The app calls `getT()` already, so it has a server module, maybe in another package
 */
export async function hookWorksOnServer (range: string | undefined, imported: Set<string>, usesGetT: boolean, cwd = process.cwd()): Promise<boolean> {
  const version = await nextI18nextVersion(range, cwd)
  if (version !== undefined) {
    const [, major = '0', minor = '0'] = /^[\^~>=v\s]*(\d+)(?:\.(\d+))?/.exec(version) ?? []
    if (+major < 16 || (+major === 16 && +minor < 6)) return false
  }
  return !imported.has('createServerI18next') && (imported.has('initServerI18next') || !usesGetT)
}

/**
 * The project's source files by absolute path, with the given ones under their own path: `extract.input` may leave
 * out the routes that render a component, or the server module. Without those of nested packages, whose imports
 * resolve by a tsconfig of their own.
 */
export async function withProjectFiles (contents: Map<string, string>, cwd = process.cwd()): Promise<Map<string, string>> {
  const files = await glob(['**/*.{ts,tsx,mts,js,jsx,mjs}', '*/**/package.json'], {
    cwd,
    absolute: true,
    nodir: true,
    ignore: ['**/node_modules/**', '**/.next/**', '**/{dist,build,out}/**', 'public/**', '**/*.{test,spec,stories,story}.*', '**/{__tests__,__mocks__,__fixtures__}/**']
  })
  const given = new Set([...contents.keys()].map(file => realPath(file, cwd)))
  const nested = files.filter(file => basename(file) === 'package.json').map(file => dirname(file) + sep)
  const others = files.filter(file => basename(file) !== 'package.json' && !nested.some(dir => file.startsWith(dir)) && !given.has(realPath(file, cwd)))
  const codes = await Promise.all(others.map(file => readFile(file, 'utf-8').catch(() => '')))
  return new Map([...others.map((file, i): [string, string] => [file, codes[i]]), ...contents])
}

/** Whether a file belongs to the project's own package, not to another one of the workspace. */
export function inOwnPackage (file: string, cwd = process.cwd()): boolean {
  let dir = dirname(realPath(file, cwd))
  while (dir !== dirname(dir) && !existsSync(join(dir, 'package.json'))) dir = dirname(dir)
  return dir === realPath(cwd, cwd)
}
