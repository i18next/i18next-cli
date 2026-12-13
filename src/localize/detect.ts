import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { I18nextToolkitConfig } from '../types.js'
import { readProjectDeps } from '../utils/file-utils.js'

/** Frontend framework classification used by the `localize` orchestrator. */
export type DetectedFramework = 'react' | 'next' | 'vue' | 'svelte' | 'angular' | 'unknown'

export interface DetectedStack {
  /** The detected frontend framework (`next` takes precedence over `react`). */
  framework: DetectedFramework
  /** Whether i18next (or a framework binding like react-i18next) is a dependency */
  hasI18next: boolean
  /** Whether TypeScript is in use (tsconfig.json present) */
  hasTypeScript: boolean
  /** Path of an existing i18n init file (relative to cwd), if any */
  initFile: string | null
  /** Next.js App Router detected (`app/` or `src/app/` directory) */
  hasAppRouter: boolean
  /** A Next.js app that instrument writes next-i18next calls for: next-i18next installed, or no i18next at all */
  usesNextI18next: boolean
  /**
   * The app uses inlang Paraglide: `@inlang/paraglide-js` is a dependency, a
   * `project.inlang/` dir that does not load the inlang i18next plugin, or one
   * that does next to Paraglide's compiled output (`src/paraglide/`, `src/lib/paraglide/`)
   */
  hasParaglide: boolean
}

/**
 * Whether a `project.inlang/` dir loads the inlang i18next plugin, as the one
 * `init --inlang` writes: the i18next JSON files stay the source and inlang
 * tools (Sherlock, Fink) only edit them, so it is no sign of Paraglide by
 * itself. Unreadable settings count as no.
 */
async function inlangProjectReadsI18next (dir: string): Promise<boolean> {
  try {
    const settings = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf-8'))
    const modules: unknown = settings?.modules
    return Array.isArray(modules) && modules.some(m => typeof m === 'string' && m.includes('plugin-i18next'))
  } catch {
    return false
  }
}

async function pathExists (path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * Detects the project stack relevant to the `localize` orchestrator:
 * frontend framework, i18next presence, an existing i18n init file,
 * Next.js App Router usage and inlang Paraglide usage.
 *
 * All checks are `process.cwd()`-relative (run from the package directory
 * in monorepos).
 *
 * @param findInitFile - locator for an existing i18n init file
 *                       (injected to reuse the instrumenter's implementation)
 */
export async function detectStack (
  findInitFile: () => Promise<string | null>
): Promise<DetectedStack> {
  const deps = await readProjectDeps()
  const has = (name: string) => !!deps[name]

  let framework: DetectedFramework = 'unknown'
  if (has('next')) framework = 'next'
  else if (has('react') || has('react-i18next')) framework = 'react'
  else if (has('vue') || has('nuxt')) framework = 'vue'
  else if (has('svelte') || has('@sveltejs/kit')) framework = 'svelte'
  else if (has('@angular/core')) framework = 'angular'

  const cwd = process.cwd()
  const hasAppRouter = framework === 'next' &&
    (await pathExists(join(cwd, 'app')) || await pathExists(join(cwd, 'src', 'app')))

  // Paraglide can also be compiled over the i18next files with `npx`, without
  // the dependency: its output dir (the default and the SvelteKit one) tells.
  const inlangDir = join(cwd, 'project.inlang')
  const hasParaglide = has('@inlang/paraglide-js') ||
    (await pathExists(inlangDir) && (
      !await inlangProjectReadsI18next(inlangDir) ||
      await pathExists(join(cwd, 'src', 'paraglide')) ||
      await pathExists(join(cwd, 'src', 'lib', 'paraglide'))
    ))

  return {
    framework,
    hasI18next: has('i18next') || has('react-i18next'),
    hasTypeScript: await pathExists(join(cwd, 'tsconfig.json')),
    initFile: await findInitFile(),
    hasAppRouter,
    hasParaglide,
    usesNextI18next: framework === 'next' && (has('next-i18next') || !(has('i18next') || has('react-i18next'))),
  }
}

/** File extensions associated with frameworks the instrumenter cannot transform natively. */
const STACK_EXTENSIONS: Partial<Record<DetectedFramework, string[]>> = {
  vue: ['.vue', 'vue'],
  svelte: ['.svelte', 'svelte'],
}

/**
 * Checks whether a configured plugin covers the detected stack's file
 * extension via `instrumentExtensions` or `lintExtensions` — in which case
 * the instrument/extract runners can process the stack's files through the
 * plugin hooks and `localize` runs the full flow.
 */
export function hasStackPlugin (config: I18nextToolkitConfig, framework: DetectedFramework): boolean {
  const extensions = STACK_EXTENSIONS[framework]
  if (!extensions || !config.plugins?.length) return false
  return config.plugins.some((plugin: any) => {
    const declared: string[] = [
      ...(plugin.instrumentExtensions || []),
      ...(plugin.lintExtensions || []),
    ]
    return declared.some(ext => extensions.includes(ext))
  })
}
