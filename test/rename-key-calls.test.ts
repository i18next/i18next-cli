/* eslint-disable no-template-curly-in-string */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runRenameKey } from '../src/rename-key'
import type { I18nextToolkitConfig } from '../src/types'

describe('rename-key: the calls and elements in the code', () => {
  let dir: string
  let warnings: string[]

  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'rename-key-calls-')) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  /** Renames a key in one file and returns the code afterwards. Every namespace has the keys of `translations`. */
  const rename = async (from: string, to: string, code: string, options: {
    file?: string
    extract?: Partial<I18nextToolkitConfig['extract']>
    plugins?: I18nextToolkitConfig['plugins']
    translations?: Record<string, object>
    dryRun?: boolean
  } = {}): Promise<string> => {
    const file = join(dir, options.file ?? 'a.tsx')
    await writeFile(file, code)
    await mkdir(join(dir, 'locales/en'), { recursive: true })
    const translations = options.translations ?? { translation: { title: 'Title' }, common: { title: 'Title' }, other: {} }
    for (const [ns, content] of Object.entries(translations)) await writeFile(join(dir, `locales/en/${ns}.json`), JSON.stringify(content))
    warnings = []
    const logger = { info: vi.fn(), error: vi.fn(), warn: (message: string) => { warnings.push(message.replace(`${dir}/`, '').replace(`${dir}\\`, '').trim()) } }
    const config: I18nextToolkitConfig = {
      locales: ['en'],
      extract: { input: [join(dir, '*.{ts,tsx,js,vue,svelte}')], output: join(dir, 'locales/{{language}}/{{namespace}}.json'), ...options.extract },
      plugins: options.plugins
    }
    const result = await runRenameKey(config, from, to, { dryRun: options.dryRun }, logger)
    expect(result.error).toBeUndefined()
    return readFile(file, 'utf-8')
  }

  describe('options with braces and trailing commas (#391)', () => {
    it.each([
      ["t('title', { user: { name: 'Jan' } })", "t('heading', { user: { name: 'Jan' } })"],
      ["t('title', { defaultValue: 'Hi {{name}}', name })", "t('heading', { defaultValue: 'Hi {{name}}', name })"],
      ["t('title', { a: `{ ${b}`, c: '}' })", "t('heading', { a: `{ ${b}`, c: '}' })"],
      ["t('title', { /* } */ a: 1 })", "t('heading', { /* } */ a: 1 })"],
      ["t('title', { a: { b: { c: { d: { e: 1 } } } } })", "t('heading', { a: { b: { c: { d: { e: 1 } } } } })"],
      ["t('title',)", "t('heading',)"],
      ["t(\n  'title',\n  {\n    name,\n  },\n)", "t(\n  'heading',\n  {\n    name,\n  },\n)"],
      ["t('title', options)", "t('heading', options)"],
      ["t('title', 'Default', { user: { name } })", "t('heading', 'Default', { user: { name } })"],
    ])('%s', async (before, after) => {
      expect(await rename('title', 'heading', before)).toBe(after)
      expect(warnings).toEqual([])
    })

    it.each([
      ["t('title', { user: { name: 'Jan' } })", "t('title', { user: { name: 'Jan' }, ns: 'other' })"],
      ["t('title', { name, })", "t('title', { name, ns: 'other', })"],
      ["t('title', {\n  name, // the name\n})", "t('title', {\n  name, ns: 'other', // the name\n})"],
      ["t('title',)", "t('title', { ns: 'other' },)"],
      ['t("title", {})', 't("title", { ns: "other" })'],
      ["t('title', { ...rest })", "t('title', { ...rest, ns: 'other' })"],
      ["t('title', options)", "t('other:title', options)"],
      ["t('title', 'Default', options)", "t('other:title', 'Default', options)"],
      ["t(['title', 'label'])", "t(['other:title', 'label'])"],
      ['t($ => $.title)', "t($ => $.title, { ns: 'other' })"],
    ])('to another namespace: %s', async (before, after) => {
      expect(await rename('title', 'other:title', before)).toBe(after)
      expect(warnings).toEqual([])
    })

    it.each([
      ["t('title', { name, ns: 'common', count: 1 })", "t('heading', { name, count: 1 })"],
      ["t('title', { ns: 'common', ...rest })", "t('heading', { ...rest })"],
      ["t('title', { name, ns: 'common' /* t('common:title') */, })", "t('heading', { name, })"],
      ["t('title', { name, ns: 'common', })", "t('heading', { name, })"],
      ["t('title', {\n  name, // the name\n  ns: 'common',\n})", "t('heading', {\n  name, // the name\n})"],
      ["t('title', 'Default', { ns: 'common' })", "t('heading', 'Default')"],
      ["t('title', { user: { ns: 'common' }, ns: 'common' })", "t('heading', { user: { ns: 'common' } })"],
    ])('out of a namespace: %s', async (before, after) => {
      expect(await rename('common:title', 'heading', before)).toBe(after)
      expect(warnings).toEqual([])
    })

    it('changes the call with the key, not the next one, when a regular expression has a quote', async () => {
      const code = "t('title', { name: name.replace(/\"/g, '') })\nt('label', { name: name.replace(/\"/g, '') })\n"
      expect(await rename('title', 'other:title', code)).toBe(code.replace("'') })\nt('label'", "''), ns: 'other' })\nt('label'"))
    })
  })

  describe('forms of the key', () => {
    it.each([
      ["t(('title'))", "t(('heading'))"],
      ["t('title' as any)", "t('heading' as any)"],
      ["t<string>('title')", "t<string>('heading')"],
      ["t(isNew ? 'label' : 'title')", "t(isNew ? 'label' : 'heading')"],
      ["t(['title', 'label'])", "t(['heading', 'label'])"],
      ["i18n?.t('title')", "i18n?.t('heading')"],
      ["t('label', { a: t('title', { b: t('title') }) })", "t('label', { a: t('heading', { b: t('heading') }) })"],
      ['const e = "\u00fc\u{1F600}"; t(\'title\')', 'const e = "\u00fc\u{1F600}"; t(\'heading\')'],
      ["t('title2'); t('subtitle'); t('title.more')", "t('title2'); t('subtitle'); t('title.more')"],
    ])('%s', async (before, after) => {
      expect(await rename('title', 'heading', before)).toBe(after)
    })

    it('writes a key with quotes as valid code', async () => {
      const code = "t('title')\nt(\"title\")\nconst a = <Trans i18nKey=\"title\" />\n"
      expect(await rename('title', 'Don\'t say "no"', code))
        .toBe("t('Don\\'t say \"no\"')\nt(\"Don't say \\\"no\\\"\")\nconst a = <Trans i18nKey=\"Don't say &quot;no&quot;\" />\n")
    })

    it('finds a key that is written with an escape', async () => {
      expect(await rename("Don't", 'dont', "t('Don\\'t')", { translations: { translation: { "Don't": 'x' } } })).toBe("t('dont')")
    })
  })

  describe('<Trans>', () => {
    it.each([
      ['<Trans i18nKey="title" />', '<Trans i18nKey="heading" />'],
      ["<Trans i18nKey={'title'} />", "<Trans i18nKey={'heading'} />"],
      ['<Trans i18nKey={ `title` }>text</Trans>', '<Trans i18nKey={ `heading` }>text</Trans>'],
      ['<MyTrans i18nKey="title" />', '<MyTrans i18nKey="heading" />'],
      ["<Trans i18nKey={'title' + x} />", "<Trans i18nKey={'title' + x} />"],
    ])('%s', async (before, after) => {
      expect(await rename('title', 'heading', `const a = ${before}`)).toBe(`const a = ${after}`)
    })

    it('changes the ns attribute with the namespace', async () => {
      const code = 'const a = <Trans i18nKey="title" ns="common" count={1} />\nconst b = <Trans i18nKey="title" />\n'
      expect(await rename('common:title', 'other:title', code)).toBe(code.replace('ns="common"', 'ns="other"'))
      expect(await rename('common:title', 'heading', code)).toBe(code.replace('"title" ns="common"', '"heading"'))
      expect(await rename('translation:title', 'other:title', code)).toBe(code.replace('"title" />', '"title" ns="other" />'))
    })
  })

  describe('the namespace of a call', () => {
    const component = (hook: string, call: string) => `function A () { const { t } = ${hook}; return ${call} }\n`

    it('is the one of the hook', async () => {
      const common = component("useTranslation('common')", "t('title')")
      const own = component('useTranslation()', "t('title')")
      expect(await rename('common:title', 'common:heading', common + own)).toBe(common.replace("t('title')", "t('heading')") + own)
      expect(await rename('translation:title', 'translation:heading', common + own)).toBe(common + own.replace("t('title')", "t('heading')"))
      expect(await rename('common:title', 'other:title', common + own)).toBe(common.replace("t('title')", "t('title', { ns: 'other' })") + own)
      expect(await rename('common:title', 'translation:heading', common + own)).toBe(common.replace("t('title')", "t('heading', { ns: 'translation' })") + own)
      expect(warnings).toEqual([])
    })

    it('is the one of the `t` a <Trans> gets', async () => {
      const code = component("useTranslation('common')", '<Trans t={t} i18nKey="title" />')
      expect(await rename('common:title', 'common:heading', code)).toBe(code.replace('"title"', '"heading"'))
    })

    it('comes with a keyPrefix', async () => {
      const translations = { translation: { title: 'a' }, common: { page: { title: 'b' } }, other: {} }
      const code = component("useTranslation('common', { keyPrefix: 'page' })", "t('title')")
      expect(await rename('common:page.title', 'common:page.heading', code, { translations })).toBe(code.replace("t('title')", "t('heading')"))
      expect(await rename('title', 'heading', code, { translations })).toBe(code)
      expect(warnings).toEqual([])

      const list = component("useTranslation('common', { keyPrefix: 'page' })", "t(['title', 'page.title'])")
      expect(await rename('common:page.title', 'common:page.heading', list, { translations })).toBe(list)
      expect(warnings.at(-1)).toMatch(/^a\.tsx:1:\d+$/)
      expect(await rename('common:page.title', 'common:heading', code, { translations })).toBe(code)
      expect(warnings.at(-1)).toMatch(/^a\.tsx:1:\d+$/)
    })

    it('can be a constant', async () => {
      const code = "const NS = 'common'\nt('title', { ns: NS })\n"
      expect(await rename('common:title', 'common:heading', code)).toBe(code.replace("'title'", "'heading'"))
      expect(await rename('common:title', 'other:heading', code)).toBe("const NS = 'common'\nt('heading', { ns: 'other' })\n")
    })

    it('can be a list', async () => {
      const code = "t('title', { ns: ['common', 'other'] })"
      const translations = { translation: { title: 'a' }, common: { title: 'b' }, other: {} }
      expect(await rename('common:title', 'common:heading', code, { translations })).toBe(code.replace("'title'", "'heading'"))
      expect(await rename('translation:title', 'translation:heading', code, { translations })).toBe(code)
      expect(warnings).toEqual([])
    })

    it('is judged for each string on its own', async () => {
      const code = "t(isNew ? 'title' : 'common:title')"
      expect(await rename('common:title', 'common:heading', code)).toBe("t(isNew ? 'title' : 'common:heading')")
      expect(await rename('translation:title', 'translation:heading', code)).toBe("t(isNew ? 'heading' : 'common:title')")
    })
  })

  describe('what is left to do by hand', () => {
    it.each([
      // An `ns` for the call would move the other key as well
      ["t(isNew ? 'title' : key, { ns: 'common' })", 'common:title', 'other:title', 'a.tsx:1:3'],
      // The namespace is not known
      ["t('title', { ns: props.ns })", 'common:title', 'common:heading', 'a.tsx:1:3'],
      ["t('title', { ns: isNew ? 'common' : 'other' })", 'common:title', 'common:heading', 'a.tsx:1:3'],
      ['const a = <Trans i18nKey="title" ns={NS} />', 'common:title', 'common:heading', 'a.tsx:1:26'],
      ["const o = { ns: 'common' }; t('title', o)", 'common:title', 'other:title', 'a.tsx:1:31'],
      ['const a = <Trans i18nKey="title" tOptions={{ ns: \'common\' }} />', 'common:title', 'heading', 'a.tsx:1:26'],
      // The key is not a string of the call
      ['const a = <p><Trans>title</Trans></p>', 'title', 'heading', 'a.tsx:1:14'],
      ["t('label', 'See $t(title)')", 'title', 'heading', 'a.tsx:1:3'],
      ["t('title', { context: 'new' })", 'title_new', 'heading', 'a.tsx:1:3'],
      // The edit would end the string or text around the call
      ['const s = "<Trans i18nKey=\'title\' />"', 'title', 'other:title', 'a.tsx:1:12'],
      ["const s = 't($ => $.title)'", 'title', 'other:title', 'a.tsx:1:12'],
      ["const a = <p>Use t('title')</p>", 'title', 'other:title', 'a.tsx:1:18'],
    ])('%s: %s to %s', async (code, from, to, place) => {
      expect(await rename(from, to, code)).toBe(code)
      expect(warnings.slice(1)).toEqual([place])
    })

    it('a key inside the renamed group', async () => {
      const translations = { translation: { page: { title: 'a' }, pages: 'b' }, common: {} }
      const code = "t('page', { returnObjects: true })\nt('page.title')\nt('pages')\n"
      expect(await rename('page', 'home', code, { translations })).toBe(code.replace("'page'", "'home'"))
      expect(warnings.slice(1)).toEqual(['a.tsx:2:3'])
    })

    it('a key that a plugin adds', async () => {
      const plugins: I18nextToolkitConfig['plugins'] = [{ name: 'adds', onVisitNode: (node, context) => { if (node.type === 'DebuggerStatement') context.addKey({ key: 'title' }) } }]
      expect(await rename('title', 'heading', 'debugger', { plugins })).toBe('debugger')
      expect(warnings.slice(1)).toEqual(['a.tsx'])
    })
  })

  it('lists a call that can get its `t` from elsewhere, when only the renamed namespace has the key', async () => {
    const code = "function Row ({ t }) { return <Trans t={t} i18nKey=\"title\" /> }\nfunction Cell ({ t }) { return t('title') }\n"
    expect(await rename('common:title', 'common:heading', code, { translations: { translation: {}, common: { title: 'b' } } })).toBe(code)
    expect(warnings.slice(1)).toEqual(['a.tsx:1:52', 'a.tsx:2:34'])

    expect(await rename('common:title', 'title', code, { translations: { translation: {}, common: { title: 'b' } } })).toBe(code)
    expect(warnings).toEqual([])

    expect(await rename('common:title', 'common:heading', code)).toBe(code)
    expect(warnings).toEqual([])
  })

  it('lists the places where they stand after the rename', async () => {
    const code = "t('title', {\n  ns: 'common',\n  name\n})\nconst KEY = 'title'\nfunction A () { const { t } = useTranslation('common'); return t(KEY) }\n"
    expect(await rename('common:title', 'heading', code)).toBe(code.replace("  ns: 'common',\n", '').replace("t('title'", "t('heading'"))
    expect(warnings.slice(1)).toEqual(['a.tsx:5:66'])
    await rename('common:title', 'heading', code, { dryRun: true })
    expect(warnings.slice(1)).toEqual(['a.tsx:6:66'])
  })

  // Windows and root can read a file without read permission
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('writes no file when one can not be read', async () => {
    await writeFile(join(dir, 'b.tsx'), "t('title')")
    await chmod(join(dir, 'b.tsx'), 0)
    await expect(rename('title', 'heading', "t('title')")).rejects.toThrow('EACCES')
    expect(await readFile(join(dir, 'a.tsx'), 'utf-8')).toBe("t('title')")
  })

  describe('a namespace constant', () => {
    it('of another namespace is not listed', async () => {
      const code = "const NS = 'other'\nconst { t } = useTranslation(NS)\nt('title', { ns: NS })\nconst a = <Trans i18nKey=\"title\" ns={NS} />\nconst ALL = { other: 'other' } as const\nt('title', { ns: ALL.other })\n"
      expect(await rename('common:title', 'common:heading', code)).toBe(code)
      expect(warnings).toEqual([])
    })

    it('is known in <Trans>', async () => {
      const code = "const NS = 'common'\nconst a = <Trans i18nKey=\"title\" ns={NS} />\n"
      expect(await rename('common:title', 'common:heading', code)).toBe(code.replace('"title"', '"heading"'))
      expect(await rename('common:title', 'other:title', code)).toBe(code.replace('{NS}', "{'other'}"))
    })

    it('is not known when a parameter hides it', async () => {
      const code = "const ns = 'common'\nfunction f (ns: string) { return t('title', { ns }) }\n"
      expect(await rename('common:title', 'common:heading', code)).toBe(code)
      expect(warnings.slice(1)).toEqual(['a.tsx:2:36'])
    })
  })

  it('renames a <Trans> of any namespace that has the key when none is given', async () => {
    const code = '<Trans i18nKey="title" ns="common" />'
    expect(await rename('title', 'heading', code)).toBe(code.replace('"title"', '"heading"'))
    expect(await rename('title', 'other:title', code)).toBe(code)
    expect(warnings).toHaveLength(2)
  })

  it('renames a key that has its namespace next to an ns option', async () => {
    expect(await rename('common:title', 'common:heading', "t('common:title', { ns: 'common', count })")).toBe("t('common:heading', { ns: 'common', count })")
  })

  it('keeps a comment in empty options', async () => {
    expect(await rename('title', 'other:title', "t('title', {\n  // name,\n})")).toBe("t('title', { ns: 'other',\n  // name,\n})")
  })

  it('finds a function that starts with $', async () => {
    expect(await rename('title', 'heading', "$t('title')", { extract: { functions: ['$t'] } })).toBe("$t('heading')")
  })

  describe('a key next to one that is not known', () => {
    it.each([
      ["t(isNew ? 'title' : key)", "t(isNew ? 'other:title' : key)"],
      ["t(props.k ?? 'title')", "t(props.k ?? 'other:title')"],
      ["t([`error.${code}`, 'title'], { code })", "t([`error.${code}`, 'other:title'], { code })"],
      ["const a = <Trans i18nKey={isNew ? 'title' : key} />", "const a = <Trans i18nKey={isNew ? 'other:title' : key} />"],
    ])('%s', async (before, after) => {
      expect(await rename('title', 'other:title', before)).toBe(after)
      expect(warnings).toEqual([])
    })
  })

  describe('comments around the ns that goes', () => {
    it.each([
      ['<Trans\n  i18nKey="title" // c\n  ns="common" />', '<Trans\n  i18nKey="heading" // c\n  />'],
      ['<Trans\n  i18nKey="title" // c\n  ns="common" count={1} />', '<Trans\n  i18nKey="heading" // c\n  count={1} />'],
      ['<Trans\n  i18nKey="title"\n  ns="common"\n  count={1}\n/>', '<Trans\n  i18nKey="heading"\n  count={1}\n/>'],
      ['<Trans ns="common"i18nKey="title" />', '<Trans i18nKey="heading" />'],
      ["t('title', { name, // n\n  ns: 'common' /* shared */,\n})", "t('heading', { name, // n\n})"],
      ["t('title', { name, // n\n  ns: 'common'\n})", "t('heading', { name, // n\n})"],
      ["t('title', {\n  ns: 'common',\n  // eslint-disable-next-line\n  name\n})", "t('heading', {\n  // eslint-disable-next-line\n  name\n})"],
      ["t('title', { ns: 'common', }, extra)", "t('heading', { }, extra)"],
      ["t(\n  'title', // the key\n  { ns: 'common' }\n)", "t(\n  'heading', // the key\n)"],
      ["t('title', { ns: 'common' as const })", "t('heading')"],
      ["t(\n  'title', // the key\n  { ns: 'common' },\n)", "t(\n  'heading', // the key\n)"],
      ["t(\n  'title',\n  // the options\n  { ns: 'common' },\n)", "t(\n  'heading',\n  // the options\n)"],
    ])('%s', async (before, after) => {
      expect(await rename('common:title', 'heading', `const a = ${before}`)).toBe(`const a = ${after}`)
      expect(warnings).toEqual([])
    })
  })

  it.each(['\r', '\u2028'])('finds the position after a first comment that ends in %j', async (lineBreak) => {
    const code = `// license${lineBreak}// more${lineBreak}const a = <Trans i18nKey='title' />${lineBreak}t('title')`
    expect(await rename('title', 'heading', code)).toBe(code.replaceAll("'title'", "'heading'"))
  })

  it('names the usages it can not rename', async () => {
    const code = "const KEY = 'title'\nt(KEY)\nt('title')\n  t('title', { ns: ['translation', 'common'] })\n"
    expect(await rename('translation:title', 'translation:heading', code)).toBe(code.replace("t('title')", "t('heading')"))
    expect(warnings).toEqual(['⚠️  "translation:title" could not be renamed here, please check:', 'a.tsx:2:3', 'a.tsx:4:5'])
  })

  it('names them in a dry run too, and changes nothing', async () => {
    const code = "const KEY = 'title'\nt(KEY)\nt('title')\n"
    expect(await rename('title', 'heading', code, { dryRun: true })).toBe(code)
    expect(warnings).toHaveLength(2)
  })

  it('finishes a rename that an earlier version left half done', async () => {
    const translations = { translation: { heading: 'Title' } }
    expect(await rename('title', 'heading', "t('title', { user: { name } })", { translations })).toBe("t('heading', { user: { name } })")
    expect(await rename('title', 'other:heading', "t('title', { user: { name } })", { translations: { other: { heading: 'Title' } } }))
      .toBe("t('heading', { user: { name }, ns: 'other' })")
  })

  describe('text the extractor does not parse', () => {
    it('renames the calls in comments and strings', async () => {
      const code = "// t('title', { user: { name } }) and t('label')\n/* t('title') */\nconst template = `<p>{{ $t('title') }}</p>`\n"
      expect(await rename('title', 'heading', code)).toBe(code.replaceAll("'title'", "'heading'"))
    })

    it('renames a call in a comment over several lines', async () => {
      const code = "// t('title', {\n//   ns: 'common',\n//   user: { name },\n// })\n/**\n * t('title', {\n *   ns: 'common'\n * })\n */\n"
      expect(await rename('common:title', 'common:heading', code)).toBe(code.replaceAll("'title'", "'heading'"))
      expect(await rename('common:title', 'heading', code)).toBe("// t('heading', {\n//   user: { name },\n// })\n/**\n * t('heading')\n */\n")
      expect(warnings).toEqual([])
    })

    it('gives a comment the namespace the extractor reads for it', async () => {
      const code = "function A () { const { t } = useTranslation('common'); return t(`${x}`) }\n// t('title')\n"
      expect(await rename('common:title', 'common:heading', code)).toBe(code.replace("'title'", "'heading'"))
      expect(await rename('translation:title', 'translation:heading', code)).toBe(code)
    })

    it('renames the calls in a file with a syntax error', async () => {
      const flow = "const = 1\nt('title', { a: (b: any) })\n"
      expect(await rename('title', 'heading', flow)).toBe(flow.replace("'title'", "'heading'"))
      expect(await rename('title', 'other:title', flow)).toBe(flow)
      expect(warnings.slice(1)).toEqual(['a.tsx:2:3'])

      const tags = 'const = 1\nconst a = <Trans components={{ b: <strong /> }} i18nKey="title" />\n'
      expect(await rename('title', 'other:title', tags)).toBe(tags.replace('"title"', '"title" ns="other"'))

      const code = "const = 1\nt('title', { user: { name: ')' } })\nconst a = <Trans i18nKey={'title'} />\n"
      expect(await rename('title', 'other:heading', code))
        .toBe("const = 1\nt('heading', { user: { name: ')' }, ns: 'other' })\nconst a = <Trans i18nKey={'heading'} ns=\"other\" />\n")
    })

    it('renames the calls in a .vue file without a plugin', async () => {
      const code = '<template>\n  <p :title="$t(\'title\', { user: { name: \')\' } })">{{ $t(\'title\') }} don\'t</p>\n</template>\n<script setup lang="ts">\nconst label = t("title", { count: 1, })\n</script>\n'
      expect(await rename('title', 'heading', code, { file: 'a.vue' })).toBe(code.replaceAll("'title'", "'heading'").replace('"title",', '"heading",'))
      expect(await rename('title', 'other:title', code, { file: 'a.vue' })).toBe(code
        .replace("name: ')' } }", "name: ')' }, ns: 'other' }").replace("$t('title') }}", "$t('title', { ns: 'other' }) }}").replace('count: 1,', 'count: 1, ns: "other",'))
    })

    it('renames a key next to attributes that are not JavaScript', async () => {
      const code = '<Trans {t} i18nKey="title" />\n'
      expect(await rename('title', 'heading', code, { file: 'a.svelte' })).toBe('<Trans {t} i18nKey="heading" />\n')
      expect(await rename('title', 'other:title', code, { file: 'a.svelte' })).toBe(code)
      expect(warnings.at(-1)).toMatch(/^a\.svelte:1:\d+$/)
    })

    it('finds the calls of a plugin that prints the code again', async () => {
      const print = (code: string) => code.replace("t('title', { count: 1 })", 't("title", {\n    count: 1,\n});')
      const plugins = [{ name: 'prints', onLoad: (code: string) => print(/<script>([\s\S]*)<\/script>/.exec(code)![1]) }]
      const code = "<script>const { t } = useTranslation('common'); const a = t('title', { count: 1 }); const b = t('title')</script>\n"
      expect(await rename('common:title', 'common:heading', code, { file: 'a.vue', plugins })).toBe(code.replaceAll("'title'", "'heading'"))
      expect(await rename('translation:title', 'translation:heading', code, { file: 'a.vue', plugins })).toBe(code)
      expect(warnings).toEqual([])
    })

    it('lists the calls that can be the one a plugin rewrote', async () => {
      const plugins = [{ name: 'rewrites', onLoad: () => "const { t } = useTranslation('common'); t('title', { a: 1 })" }]
      const code = "<script>const { t } = useTranslation('common'); t('title', { b: 1 })</script>\n"
      expect(await rename('translation:title', 'translation:heading', code, { file: 'a.vue', plugins })).toBe(code.replace("'title'", "'heading'"))
      expect(await rename('common:title', 'common:heading', code, { file: 'a.vue', plugins })).toBe(code)
      expect(warnings.slice(1)).toEqual(['a.vue:1:49'])
    })

    it('renames the same call of two functions only when it is clear which one is meant', async () => {
      const plugins = [{ name: 'script', onLoad: (code: string) => /<script>([\s\S]*)<\/script>/.exec(code)![1] }]
      const code = "<script>function A () { const { t } = useTranslation('common'); t('title') }\nfunction B () { const { t } = useTranslation('translation'); t('title') }</script>\n"
      expect(await rename('common:title', 'other:title', code, { file: 'a.vue', plugins })).toBe(code)
      expect(warnings.slice(1)).toEqual(['a.vue:1:65', 'a.vue:2:62'])

      const prefixed = code.replace("useTranslation('translation')", "useTranslation('common', { keyPrefix: 'page' })")
      expect(await rename('common:title', 'common:heading', prefixed, { file: 'a.vue', plugins })).toBe(prefixed)
      expect(warnings).toHaveLength(3)
    })

    it('renames in the file itself when a plugin gives the extractor another text', async () => {
      const plugins = [{ name: 'script-of-vue', onLoad: (code: string) => /<script>([\s\S]*)<\/script>/.exec(code)?.[1] }]
      const script = "const { t } = useTranslation('common'); t('title')"
      const code = `<template>{{ $t('common:title') }}</template>\n<script>${script}</script>\n`
      expect(await rename('common:title', 'common:heading', code, { file: 'a.vue', plugins })).toBe(code.replace("'common:title'", "'common:heading'").replace("t('title')", "t('heading')"))
      expect(warnings).toEqual([])
    })
  })
})
