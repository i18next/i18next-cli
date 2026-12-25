import { ConsoleLogger } from './utils/logger.js'
import { mergeResourcesAsInterface } from 'i18next-resources-for-ts'
import { glob } from 'glob'
import { createSpinnerLike } from './utils/wrap-ora.js'
import { styleText } from 'node:util'
import { mkdir, readFile, writeFile, access } from 'node:fs/promises'
import { basename, extname, resolve, dirname, join, relative } from 'node:path'
import { transform } from '@swc/core'
import type { I18nextToolkitConfig, Logger } from './types.js'
import { getOutputPath, toGlobPatterns } from './utils/file-utils.js'
import { JsonParser, JsonObjectNode } from '@croct/json5-parser'
import yaml from 'yaml'
import vm from 'node:vm'

/**
 * Represents a translation resource with its namespace name and content
 */
interface Resource {
  /** The namespace name (filename without extension) */
  name: string;
  /** The parsed JSON resources object */
  resources: object;
}

/**
 * The `parseInterpolation` value for ICU or MF2 messages: `'icu'` / `'mf2'` (typed arguments) when the
 * project's i18next is 26.5.0 or later, else `false` (no argument checks, needs 26.2.0). Looks for
 * node_modules/i18next from the working directory upwards, so hoisted monorepo installs count.
 */
async function parseInterpolationFor (messageFormat: 'icu' | 'mf2'): Promise<string> {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    try {
      const { version } = JSON.parse(await readFile(join(dir, 'node_modules', 'i18next', 'package.json'), 'utf-8'))
      const [major, minor] = String(version).split('.').map(Number)
      return major > 26 || (major === 26 && minor >= 5) ? `'${messageFormat}'` : 'false'
    } catch {}
    if (dirname(dir) === dir) return 'false'
  }
}

async function loadFile (file: string) {
  const ext = extname(file)
  if (['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'].includes(ext)) {
    const content = await readFile(file, 'utf-8')

    const { code } = await transform(content, {
      filename: file,
      jsc: {
        parser: {
          syntax: 'typescript',
        },
        target: 'es2018'
      },
      module: {
        type: 'commonjs'
      }
    })

    const exports = {}
    const module = { exports }
    const context = vm.createContext({
      exports,
      module,
      require: (id: string) => require(id),
      console,
      process
    })

    const script = new vm.Script(code, { filename: file })
    script.runInContext(context)

    // @ts-ignore
    const exported = context.module.exports?.default || context.module.exports
    return exported
  }

  const content = await readFile(file, 'utf-8')
  if (ext === '.yaml' || ext === '.yml') {
    return yaml.parse(content)
  }
  if (ext === '.json5') {
    return JsonParser.parse(content, JsonObjectNode).toJSON()
  }
  return JSON.parse(content)
}

/**
 * Extracts namespace from file path relative to base path.
 * Preserves directory structure as namespace using forward slashes.
 *
 * @example
 * getNamespaceFromPath('public/locales/en/dashboard/user.json', 'public/locales/en')
 * // Returns: 'dashboard/user'
 */
function getNamespaceFromPath (filePath: string, basePath: string): string {
  let relativePath = relative(basePath, filePath)
  relativePath = relativePath.replace(extname(relativePath), '')

  return relativePath.replace(/\\/g, '/')
}

/**
 * Generates TypeScript type definitions for i18next translations.
 *
 * This function:
 * 1. Reads translation files based on the input glob patterns
 * 2. Generates TypeScript interfaces using i18next-resources-for-ts
 * 3. Creates separate resources.d.ts and main i18next.d.ts files
 * 4. Handles namespace detection from filenames. Supports nested namespaces when `basePath` is provided
 * 5. Supports type-safe selector API when enabled
 *
 * @param config - The i18next toolkit configuration object
 *
 * @example
 * ```typescript
 * // Configuration
 * const config = {
 *   types: {
 *     input: ['locales/en/*.json'],
 *     output: 'src/types/i18next.d.ts',
 *     enableSelector: true
 *   }
 * }
 *
 * await runTypesGenerator(config)
 * ```
 */
export async function runTypesGenerator (
  config: I18nextToolkitConfig,
  options: { quiet?: boolean, logger?: Logger, checkOnly?: boolean } = {}
): Promise<{ changed: boolean, changedFiles: string[] }> {
  const internalLogger = options.logger ?? new ConsoleLogger()
  const spinner = createSpinnerLike('Generating TypeScript types for translations...\n', { quiet: !!options.quiet || !!options.checkOnly, logger: options.logger })

  try {
    config.extract.primaryLanguage ||= config.locales[0] || 'en'
    let defaultTypesInputPath = config.extract.output || `locales/${config.extract.primaryLanguage}/*.json`
    defaultTypesInputPath = getOutputPath(defaultTypesInputPath, config.extract.primaryLanguage || 'en', '*')

    if (!config.types) config.types = { input: defaultTypesInputPath, output: 'src/@types/i18next.d.ts' }
    if (config.types.input === undefined) config.types.input = defaultTypesInputPath
    if (!config.types.output) config.types.output = 'src/@types/i18next.d.ts'
    if (!config.types.resourcesFile) config.types.resourcesFile = join(dirname(config.types?.output), 'resources.d.ts')

    if (!config.types?.input || config.types?.input.length < 0) {
      console.log('No input defined!')
      return { changed: false, changedFiles: [] }
    }

    const resourceFiles = await glob(toGlobPatterns(config.types.input), { cwd: process.cwd() })
    const basePath = config.types.basePath ? getOutputPath(config.types.basePath, config.extract.primaryLanguage) : undefined

    const resources: Resource[] = []

    for (const file of resourceFiles) {
      const namespace = basePath
        ? getNamespaceFromPath(file, basePath)
        : basename(file, extname(file))

      if (basePath && namespace.startsWith('..')) {
        internalLogger.warn(styleText('yellow', `Warning: The file ${file} is outside the configured types.basePath (${basePath}). The resolved namespace "${namespace}" looks incorrect. Please ensure types.basePath is a parent directory of your translation files.`))
      }

      const parsedContent = await loadFile(file)

      // If mergeNamespaces is used, a single file can contain multiple namespaces
      // (e.g. { "translation": { ... }, "common": { ... } } in a per-language file).
      // In that case, expose each top-level key as a namespace entry so the type
      // generator will produce top-level namespace interfaces (not a language wrapper).
      if (config.extract?.mergeNamespaces && parsedContent && typeof parsedContent === 'object') {
        const keys = Object.keys(parsedContent)
        const objectKeys = keys.filter(k => parsedContent[k] && typeof parsedContent[k] === 'object')

        // If we have at least one object and we are in mergeNamespaces mode, assume it's a merged file
        if (objectKeys.length > 0) {
          for (const nsName of objectKeys) {
            resources.push({ name: nsName, resources: parsedContent[nsName] })
          }

          const nonObjectKeys = keys.filter(k => !parsedContent[k] || typeof parsedContent[k] !== 'object')
          if (nonObjectKeys.length > 0) {
            internalLogger.warn(styleText('yellow', `Warning: The file ${file} contains top-level keys that are not objects (${nonObjectKeys.join(', ')}). When 'mergeNamespaces' is enabled, top-level keys are treated as namespaces. These keys will be ignored.`))
          }
          continue
        }
      }

      resources.push({ name: namespace, resources: parsedContent })
    }

    const logMessages: string[] = []

    const enableSelector = config.types?.enableSelector || false
    const indentation = config.types?.indentation ?? config.extract.indentation ?? 2
    const interfaceDefinition = `// This file is automatically generated by i18next-cli. Do not edit manually.
${mergeResourcesAsInterface(resources, { optimize: !!enableSelector, indentation })}`

    const outputPath = resolve(process.cwd(), config.types?.output || '')
    const resourcesOutputPath = resolve(process.cwd(), config.types.resourcesFile)

    if (options.checkOnly) {
      const changedFiles: string[] = []

      let existingResources: string | null = null
      try {
        existingResources = await readFile(resourcesOutputPath, 'utf-8')
      } catch {
        existingResources = null
      }
      if (existingResources !== interfaceDefinition) {
        changedFiles.push(config.types.resourcesFile)
      }

      try {
        await access(outputPath)
      } catch {
        changedFiles.push(config.types.output || '')
      }

      return { changed: changedFiles.length > 0, changedFiles }
    }

    await mkdir(dirname(resourcesOutputPath), { recursive: true })
    await writeFile(resourcesOutputPath, interfaceDefinition)
    logMessages.push(`  ${styleText('green', '✓')} Resources interface written to ${config.types.resourcesFile}`)

    let outputPathExists
    try {
      await access(outputPath)
      outputPathExists = true
    } catch (e) {
      outputPathExists = false
    }

    // ICU and MF2 plurals like `one {{count} row}` contain double braces, which i18next's type-level
    // {{variable}} extractor would read as interpolation: i18next >= 26.5.0 parses ICU / MF2 instead,
    // >= 26.2.0 can turn it off
    const messageFormat = config.extract.messageFormat === 'icu' || config.extract.messageFormat === 'mf2' ? config.extract.messageFormat : undefined
    const parseInterpolation = messageFormat && await parseInterpolationFor(messageFormat)
    if (outputPathExists && messageFormat) {
      const existing = await readFile(outputPath, 'utf-8')
      if (!existing.includes('parseInterpolation')) {
        internalLogger.warn(styleText('yellow', `Warning: extract.messageFormat is '${messageFormat}', but ${config.types.output} does not set parseInterpolation. Add \`parseInterpolation: ${parseInterpolation};\` to CustomTypeOptions, see https://www.i18next.com/how-to/using-icu-or-mf2#typescript`))
      } else if (parseInterpolation !== 'false' && /parseInterpolation\s*:\s*false/.test(existing)) {
        logMessages.push(`  ${styleText('yellow', 'Hint:')} your i18next version can type-check ${messageFormat === 'icu' ? 'ICU' : 'MF2'} arguments: set \`parseInterpolation: ${parseInterpolation};\` in ${config.types.output}`)
      }
    }

    if (!outputPathExists) {
    // The main output file will now import from the resources file
      const importPath = relative(dirname(outputPath), resourcesOutputPath)
        .replace(/\\/g, '/').replace(/\.d\.ts$/, '') // Make it a valid module path

      // i18next's type system cannot resolve keys for `defaultNS: false` —
      // `t()` would silently accept any string. When `extract.defaultNS` is
      // disabled, derive the default namespace from the generated resources
      // instead, so the generated types stay self-consistent.
      let defaultNS = `'${config.extract.defaultNS || 'translation'}'`
      if (config.extract.defaultNS === false) {
        const sortedNamespaces = [...new Set(resources.map(r => r.name))].sort()
        // Namespaces resolved outside types.basePath already warn above; rank
        // them last so a valid sibling wins the pick, but keep them derivable —
        // they are real keys of the generated Resources interface.
        const resourceNamespaces = [
          ...sortedNamespaces.filter(ns => !ns.startsWith('..')),
          ...sortedNamespaces.filter(ns => ns.startsWith('..')),
        ]
        // Files named after locales (e.g. locales/en.json) carry no namespace
        // information. A single one is still a usable default, but multiple
        // would turn sibling languages into namespaces — keep `false` then.
        // A single locale-named sibling is enough to tell the layout apart:
        // types.input may well match more languages than `locales` lists.
        const onlyLocaleNames = resourceNamespaces.length > 1 && resourceNamespaces.some(ns => config.locales.includes(ns))
        if (resourceNamespaces.length === 0) {
          defaultNS = 'false'
        } else if (onlyLocaleNames) {
          internalLogger.warn(styleText('yellow', 'Warning: extract.defaultNS is disabled and your resource files are named after locales, so no namespace could be derived for the generated definitions — defaultNS stays false and t() will not be type-checked. Consider adjusting types.input or types.basePath.'))
          defaultNS = 'false'
        } else {
          // Unprefixed keys resolve against a single default namespace, so a
          // single name is emitted; prefer the conventional 'translation'.
          const effectiveDefault = resourceNamespaces.includes('translation') ? 'translation' : resourceNamespaces[0]
          internalLogger.warn(styleText('yellow', `Warning: extract.defaultNS is disabled, so defaultNS was derived from your resource files ('${effectiveDefault}'). Adjust the generated definitions if your runtime i18next config uses a different default namespace.`))
          defaultNS = `'${effectiveDefault}'`
        }
      }
      const fallbackNS = config.extract.fallbackNS === false
        ? 'false'
        : Array.isArray(config.extract.fallbackNS)
          ? `[${config.extract.fallbackNS.map(ns => `'${ns}'`).join(', ')}]`
          : `'${config.extract.fallbackNS}'`
      // i18next's types split keys and find interpolation variables like the runtime does, so a
      // project that changes these needs them here, or t('common::title') does not compile and
      // {name} variables go unchecked. The defaults stay out, i18next's types already use them.
      const keyAndInterpolationOptions = ([
        ['keySeparator', config.extract.keySeparator, '.'],
        ['nsSeparator', config.extract.nsSeparator, ':'],
        ['pluralSeparator', config.extract.pluralSeparator, '_'],
        ['contextSeparator', config.extract.contextSeparator, '_'],
        ['interpolationPrefix', config.extract.interpolationPrefix, '{{'],
        ['interpolationSuffix', config.extract.interpolationSuffix, '}}'],
      ] as const)
        .filter(([, value, defaultValue]) => value != null && value !== defaultValue)
        .map(([name, value]) => `\n    ${name}: ${value === false ? 'false' : `'${value}'`};`)
        .join('')

      const fileContent = `// This file is automatically generated by i18next-cli, because it was not existing. You can edit it based on your needs: https://www.i18next.com/overview/typescript#custom-type-options
import type Resources from './${importPath}';

declare module 'i18next' {
  interface CustomTypeOptions {
    enableSelector: ${typeof enableSelector === 'string' ? `"${enableSelector}"` : enableSelector};
    defaultNS: ${defaultNS};${keyAndInterpolationOptions}${config.extract.fallbackNS ? `\n    fallbackNS: ${fallbackNS};` : ''}${parseInterpolation ? `\n    parseInterpolation: ${parseInterpolation};` : ''}
    resources: Resources;
  }
}`
      await mkdir(dirname(outputPath), { recursive: true })
      await writeFile(outputPath, fileContent)
      logMessages.push(`  ${styleText('green', '✓')} TypeScript definitions written to ${config.types.output || ''}`)
    }
    spinner.succeed(styleText('bold', 'TypeScript definitions generated successfully.'))
    logMessages.forEach(msg => typeof internalLogger.info === 'function' ? internalLogger.info(msg) : console.log(msg))
    return { changed: false, changedFiles: [] }
  } catch (error) {
    spinner.fail(styleText('red', 'Failed to generate TypeScript definitions.'))
    if (typeof internalLogger.error === 'function') internalLogger.error(error)
    else console.error(error)
    return { changed: false, changedFiles: [] }
  }
}
