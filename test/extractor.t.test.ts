import { vol } from 'memfs'
import { vi, describe, it, expect, beforeEach } from 'vitest'
import { extract } from '../src/index'
import type { I18nextToolkitConfig, ExtractedKey } from '../src/index'
import { pathEndsWith } from './utils/path'

// Mocks
vi.mock('fs/promises', async () => {
  const memfs = await vi.importActual<typeof import('memfs')>('memfs')
  return memfs.fs.promises
})
vi.mock('glob', () => ({ glob: vi.fn() }))

const mockConfig: I18nextToolkitConfig = {
  locales: ['en', 'de'],
  extract: {
    input: ['src/**/*.{ts,tsx}'],
    output: 'locales/{{language}}/{{namespace}}.json',
    functions: ['t'],
    defaultNS: 'translation',
  },
}

describe('extractor: advanced t features', () => {
  beforeEach(async () => {
    vol.reset()
    vi.clearAllMocks()
    const { glob } = await import('glob')
      ;(glob as any).mockResolvedValue(['/src/App.tsx'])
  })

  it('should handle namespaces in the key (ns:key)', async () => {
    const sampleCode = `
      t('common:button.save', 'Save');
      t('app:title', 'My App');
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const configWithNs = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        nsSeparator: ':',
        defaultNS: 'translation',
      },
    }

    const results = await extract(configWithNs)

    const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))
    const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/app.json'))

    expect(commonFile).toBeDefined()
    expect(translationFile).toBeDefined()

    expect(commonFile!.newTranslations).toEqual({
      button: { save: 'Save' },
    })
    expect(translationFile!.newTranslations).toEqual({
      title: 'My App',
    })
  })

  it('should handle the "ns" option in t()', async () => {
    const sampleCode = 't(\'button.save\', { ns: \'common\', defaultValue: \'Save\' })'
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const configWithNsOptions: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        // Disable nsSeparator to ensure we are only testing the `ns` option
        nsSeparator: false,
      },
    }

    const results = await extract(configWithNsOptions)
    const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))

    expect(commonFile).toBeDefined()
    expect(commonFile!.newTranslations).toEqual({
      button: {
        save: 'Save',
      },
    })
  })

  // #291
  it('should resolve shorthand ns, defaultValue and keyPrefix options', async () => {
    const sampleCode = `
      const ns = 'common'
      const defaultValue = 'Saved!'
      t('button.save', { ns, defaultValue })
      const keyPrefix = 'form'
      const { t: tForm } = useTranslation('common', { keyPrefix })
      tForm('submit', 'Submit')
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const results = await extract({ ...mockConfig, extract: { ...mockConfig.extract, nsSeparator: false } })
    const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))

    expect(commonFile!.newTranslations).toEqual({
      button: { save: 'Saved!' },
      form: { submit: 'Submit' },
    })
  })

  describe('in react-i18next', () => {
    it('should detect the namespace from useTranslation("ns1")', async () => {
      const sampleCode = `
        const { t } = useTranslation('common');
        t('button.save', 'Save');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))

      expect(commonFile).toBeDefined()
      expect(commonFile!.newTranslations).toEqual({ button: { save: 'Save' } })
    })

    it('should detect the first namespace from useTranslation(["ns1", "ns2"])', async () => {
      const sampleCode = `
        const { t } = useTranslation(['common', 'header']);
        t('button.save', 'Save'); // Should go to 'common'
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))

      expect(commonFile).toBeDefined()
      expect(commonFile!.newTranslations).toEqual({ button: { save: 'Save' } })
    })

    it('should detect the first namespace from useTranslation(["ns1"])', async () => {
      const sampleCode = `
        const { t } = useTranslation(['common']);
        t('button.save', 'Save'); // Should go to 'common'
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))

      expect(commonFile).toBeDefined()
      expect(commonFile!.newTranslations).toEqual({ button: { save: 'Save' } })
    })

    it('should allow {ns: ...} to override the useTranslation namespace', async () => {
      const sampleCode = `
        const { t } = useTranslation('common');
        t('title', { ns: 'header', defaultValue: 'A Header' });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const headerFile = results.find(r => pathEndsWith(r.path, '/locales/en/header.json'))

      expect(headerFile).toBeDefined()
      expect(headerFile!.newTranslations).toEqual({ title: 'A Header' })
    })

    it('should allow key to override the useTranslation namespace', async () => {
      const sampleCode = `
        const { t } = useTranslation('common');
        t('header:title', { defaultValue: 'A Header' });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const headerFile = results.find(r => pathEndsWith(r.path, '/locales/en/header.json'))

      expect(headerFile).toBeDefined()
      expect(headerFile!.newTranslations).toEqual({ title: 'A Header' })
    })

    it('should detect the correct namespace from multiple useTranslation calls', async () => {
      const sampleCode = `
        function NotificationItem() {
          const { t } = useTranslation('clip')
          t('changes')
        }

        function NotificationContent() {
          const { t } = useTranslation('common')
          t('news')
        }
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const clipFile = results.find(r => pathEndsWith(r.path, '/locales/en/clip.json'))
      expect(clipFile).toBeDefined()
      expect(clipFile!.newTranslations).toEqual({ changes: 'changes' })
      const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))
      expect(commonFile).toBeDefined()
      expect(commonFile!.newTranslations).toEqual({ news: 'news' })
    })

    it('should handle keyPrefix from useTranslation options', async () => {
      const sampleCode = `
        const { t } = useTranslation('translation', { keyPrefix: 'very.deeply.nested' });
        const text = t('key'); // Should be extracted as 'very.deeply.nested.key'
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        very: {
          deeply: {
            nested: {
              key: 'key', // The default value is the unprefixed key
            },
          },
        },
      })
    })

    it('should handle keyPrefix as simple string Identifier', async () => {
      const sampleCode = `
        const MY_PREFIX = 'very.deeply.nested'

        const { t } = useTranslation('translation', { keyPrefix: MY_PREFIX });
        const text = t('key'); // Should be extracted as 'very.deeply.nested.key'
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        very: {
          deeply: {
            nested: {
              key: 'key', // The default value is the unprefixed key
            },
          },
        },
      })
    })

    it('should handle keyPrefix override in t() options', async () => {
      const sampleCode = `
        const { t } = useTranslation('translation', { keyPrefix: 'very.deeply.nested' });
        const defaultText = t('key');
        const overrideText = t('key', { keyPrefix: 'overridden.prefix' }); // Should be 'overridden.prefix.key'
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)

      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        overridden: { // Create prefix for overridden keyPrefix
          prefix: {
            key: 'key',
          },
        },
        very: { // Preserve default keyPrefix entries
          deeply: {
            nested: {
              key: 'key',
            },
          },
        },
      })
    })

    it("should take keyPrefix '' in t() options as no prefix, as i18next does (react-i18next#1955)", async () => {
      const sampleCode = `
        const { t } = useTranslation('translation', { keyPrefix: 'gridSetting' });
        t('title');
        t('close', { keyPrefix: '' });
        t($ => $.cancel, { keyPrefix: \`\` });
        // a value the extractor cannot read keeps the hook's prefix (undefined and null do at runtime too)
        t('undef', { keyPrefix: undefined });
        t('nul', { keyPrefix: null });
        t('shorthand', { keyPrefix });
        t('member', { keyPrefix: props.kp });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)

      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        close: 'close',
        cancel: 'cancel',
        gridSetting: {
          title: 'title',
          undef: 'undef',
          nul: 'nul',
          shorthand: 'shorthand',
          member: 'member',
        },
      })
    })

    it('should handle namespace as simple string Identifier', async () => {
      const sampleCode = `
        const MY_NS = 'custom_namespace'

        const { t } = useTranslation(MY_NS);
        const text = t('key');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/custom_namespace.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        key: 'key',
      })
    })

    it('should handle namespace variable with `as const` assertion', async () => {
      const sampleCode = `
        const MY_NS = 'custom_namespace' as const

        const { t } = useTranslation(MY_NS);
        const text = t('key');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/custom_namespace.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        key: 'key',
      })
    })

    it('should handle namespace variable with `satisfies` expression', async () => {
      const sampleCode = `
        const MY_NS = 'custom_namespace' satisfies string

        const { t } = useTranslation(MY_NS);
        const text = t('key');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/custom_namespace.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        key: 'key',
      })
    })

    it('should handle namespace variable with `as` type assertion', async () => {
      const sampleCode = `
        const MY_NS = 'custom_namespace' as 'custom_namespace'

        const { t } = useTranslation(MY_NS);
        const text = t('key');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/custom_namespace.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        key: 'key',
      })
    })

    it('should resolve namespace from type annotation when init is not a string literal', async () => {
      const sampleCode = `
        function getNamespace(): 'custom_namespace' { return 'custom_namespace' }
        const MY_NS: 'custom_namespace' = getNamespace()

        const { t } = useTranslation(MY_NS);
        const text = t('key');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/custom_namespace.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        key: 'key',
      })
    })

    it('should resolve namespace from type annotation in nested object', async () => {
      const sampleCode = `
        const ns = { custom: 'custom_namespace' as const } as const

        const { t } = useTranslation(ns.custom);
        const text = t('key');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/custom_namespace.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        key: 'key',
      })
    })

    it('should handle aliased t functions from useTranslation', async () => {
      const sampleCode = `
        const { t: myTr } = useTranslation('ns1');
        const { t: t2 } = useTranslation('ns2');
        myTr('key.in.ns1', 'Key 1');
        t2('key.in.ns2', 'Key 2');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const ns1File = results.find(r => pathEndsWith(r.path, '/locales/en/ns1.json'))
      const ns2File = results.find(r => pathEndsWith(r.path, '/locales/en/ns2.json'))

      expect(ns1File).toBeDefined()
      expect(ns2File).toBeDefined()

      expect(ns1File!.newTranslations).toEqual({ key: { in: { ns1: 'Key 1' } } })
      expect(ns2File!.newTranslations).toEqual({ key: { in: { ns2: 'Key 2' } } })
    })

    it('should resolve the fallback of `ns ?? "literal"` / `ns || "literal"` in useTranslation (#284)', async () => {
      const sampleCode = `
        const A = ({ ns }: { ns?: string }) => {
          const { t } = useTranslation(ns ?? 'scan');
          return t('list.title', 'List');
        };
        const B = ({ ns }: { ns?: string }) => {
          const { t } = useTranslation(ns || 'eval');
          return t('other', 'Other');
        };
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      expect(results.find(r => pathEndsWith(r.path, '/locales/en/scan.json'))!.newTranslations).toEqual({ list: { title: 'List' } })
      expect(results.find(r => pathEndsWith(r.path, '/locales/en/eval.json'))!.newTranslations).toEqual({ other: 'Other' })
    })

    it('should honour TFunction<ns> on destructured params (inline type, interface, alias) (#284)', async () => {
      const sampleCode = `
        import type { TFunction } from 'i18next';
        interface P { t: TFunction<'ns-interface'> }
        type Q = { t: TFunction<'ns-alias', 'prefix'> }
        const A = ({ t }: { t: TFunction<'ns-inline'> }) => t('a', 'A');
        const B = ({ t }: P) => t('b', 'B');
        const C = ({ t: tt }: Q) => tt('c', 'C');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      expect(results.find(r => pathEndsWith(r.path, '/locales/en/ns-inline.json'))!.newTranslations).toEqual({ a: 'A' })
      expect(results.find(r => pathEndsWith(r.path, '/locales/en/ns-interface.json'))!.newTranslations).toEqual({ b: 'B' })
      expect(results.find(r => pathEndsWith(r.path, '/locales/en/ns-alias.json'))!.newTranslations).toEqual({ prefix: { c: 'C' } })
    })

    it('should honour ReturnType<typeof useTranslation<ns>>[\'t\'] on params (#284)', async () => {
      const sampleCode = `
        import { useTranslation } from 'react-i18next';
        const build = (t: ReturnType<typeof useTranslation<'order-banner'>>['t']) => ({ title: t('generic.title', 'Title') });
        const build2 = ({ t }: { t: ReturnType<typeof useTranslation<'order-banner', 'generic'>>['t'] }) => t('cta', 'CTA');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      expect(results.find(r => pathEndsWith(r.path, '/locales/en/order-banner.json'))!.newTranslations)
        .toEqual({ generic: { title: 'Title', cta: 'CTA' } })
    })

    it('should let a wrapper that forwards its key to a scoped t inherit that scope (#284)', async () => {
      const sampleCode = `
        import { useCallback } from 'react';
        import { useTranslation } from 'react-i18next';
        const useResolve = ({ t: tProp }) => {
          const { t: tLocal } = useTranslation('anonymous-account');
          const t = useCallback((key: string, options?: any): string => {
            if (tProp) return tProp(key, { ...options, defaultValue: tLocal(key, options) });
            return tLocal(key, options);
          }, [tProp, tLocal]);
          const t2 = (key: string) => tLocal(key);
          return t('welcome', 'Welcome') + t2('login', 'Login');
        };
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      expect(results.find(r => pathEndsWith(r.path, '/locales/en/anonymous-account.json'))!.newTranslations)
        .toEqual({ welcome: 'Welcome', login: 'Login' })
    })

    it('should resolve union / generic-constrained TFunction namespaces to the first member, but not named aliases (#284)', async () => {
      const sampleCode = `
        import type { TFunction } from 'i18next';
        type Namespace = 'ns-alias' | 'other';
        type Base = { id: string };
        const A = ({ t }: { t: TFunction<'ns-union' | 'other'> }) => t('a', 'A');
        function B<Ns extends 'ns-generic' | 'other'>(props: { t: TFunction<Ns> }) { return props.t('b', 'B'); }
        const C = <Ns extends 'ns-generic2' | 'other'>({ t }: { t: TFunction<Ns> }) => t('c', 'C');
        // named alias (could be an app-wide union): not guessed, falls back to defaultNS
        const D = (t: TFunction<Namespace>) => t('d', 'D');
        const D2 = <Ns extends Namespace>(t: TFunction<Ns>) => t('d2', 'D2');
        interface P { t: TFunction<'ns-props'> }
        const E = (props: P) => props.t('e', 'E');
        // overload + implementation with intersection type and optional t
        function F<Ns extends 'ns-inter' | 'other'>(props: Base & { t: TFunction<Ns> }): string
        function F<Ns extends 'ns-inter' | 'other' | 'more'>({ t, id }: Base & { t?: TFunction<Ns>; removeFile?: () => void }) { return t('f', 'F'); }
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const ns = (n: string) => results.find(r => pathEndsWith(r.path, `/locales/en/${n}.json`))?.newTranslations
      expect(ns('ns-union')).toEqual({ a: 'A' })
      expect(ns('ns-generic')).toEqual({ b: 'B' })
      expect(ns('ns-generic2')).toEqual({ c: 'C' })
      expect(ns('ns-props')).toEqual({ e: 'E' })
      expect(ns('ns-inter')).toEqual({ f: 'F' })
      expect(ns('ns-alias')).toBeUndefined()
      expect(ns('translation')).toEqual({ d: 'D', d2: 'D2' })
      expect(ns('other')).toBeUndefined()
    })

    it('should resolve useTranslation([...] as const) and useTranslation(NS_CONST) arrays (#284)', async () => {
      const sampleCode = `
        const NS = ['ns-const', 'other'] as const;
        const A = () => { const { t } = useTranslation(['ns-asconst', 'other'] as const); return t('a', 'A'); };
        const B = () => { const { t } = useTranslation(NS); return t('b', 'B'); };
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      expect(results.find(r => pathEndsWith(r.path, '/locales/en/ns-asconst.json'))!.newTranslations).toEqual({ a: 'A' })
      expect(results.find(r => pathEndsWith(r.path, '/locales/en/ns-const.json'))!.newTranslations).toEqual({ b: 'B' })
    })

    it('should resolve useTranslation(ns) from a param default or the first member of its union type (#284)', async () => {
      const sampleCode = `
        import type { FC } from 'react';
        type WebUploadProps = { Ns?: 'ns-default' | 'other' };
        const A: FC<WebUploadProps> = ({ Ns = 'ns-default', next }) => { const { t } = useTranslation(Ns); return t('a', 'A'); };
        const B = ({ ns }: { ns: 'ns-union' | 'other' }) => { const { t } = useTranslation(ns); return t('b', 'B'); };
        function C(ns = 'ns-plain') { const { t } = useTranslation(ns); return t('c', 'C'); }
        const D = ({ ns: n = 'ns-renamed' }: { ns?: string }) => { const { t } = useTranslation(n); return t('d', 'D'); };
        // default beats the union's first member
        const E = ({ ns = 'ns-e' }: { ns?: 'other' | 'ns-e' }) => { const { t } = useTranslation(ns); return t('e', 'E'); };
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const ns = (n: string) => results.find(r => pathEndsWith(r.path, `/locales/en/${n}.json`))?.newTranslations
      expect(ns('ns-default')).toEqual({ a: 'A' })
      expect(ns('ns-union')).toEqual({ b: 'B' })
      expect(ns('ns-plain')).toEqual({ c: 'C' })
      expect(ns('ns-renamed')).toEqual({ d: 'D' })
      expect(ns('ns-e')).toEqual({ e: 'E' })
      expect(ns('other')).toBeUndefined()
      expect(ns('translation')).toBeUndefined()
    })

    it('should handle array destructuring from useTranslation', async () => {
      const sampleCode = `
        const [t] = useTranslation('common');
        t('button.submit', 'Submit');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))

      expect(commonFile).toBeDefined()
      expect(commonFile!.newTranslations).toEqual({ button: { submit: 'Submit' } })
    })

    it('should extract all possible keys from a ternary in the context option', async () => {
      const sampleCode = `
        const isMale = true;
        t('friend', 'A friend', { context: isMale ? 'male' : 'female' });
        t('alert', 'An alert', { context: isImportant ? 'important' : undefined });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      // This expectation is correct: for dynamic context, we need the base key and all variants.
      expect(translationFile!.newTranslations).toEqual({
        friend: 'A friend', // base key
        friend_male: 'A friend',
        friend_female: 'A friend',
        alert: 'An alert', // base key
        alert_important: 'An alert', // undefined is ignored
      })
    })

    it('should extract all possible keys from template string in the context option', async () => {
      const sampleCode = `
        const isFemale = true;
        t('friend', 'A friend', { context: \`$\{isFemale ? 'fe' : ''}male\` });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      // This expectation is correct: for dynamic context, we need the base key and all variants.
      expect(translationFile!.newTranslations).toEqual({
        friend: 'A friend', // base key, dynamic context
        friend_male: 'A friend',
        friend_female: 'A friend',
      })
    })

    it('should extract static contexts', async () => {
      const sampleCode = `
        t('alert.text', 'An alert', { context: true });
        t('alert.number', 'A numeric alert', { context: 10 });
        t('alert.empty', 'An empty alert', { context: '' });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        alert: {
          text_true: 'An alert', // no base key, static context
          number_10: 'A numeric alert', // no base key, static context
          empty: 'An empty alert', // context is ''
        }
      })
    })

    it('should extract all possible keys with a ternary first argument', async () => {
      const sampleCode = `
        const isOpen = true;
        t('open', 'Open');
        t('closed', 'Closed');
        t(isOpen ? 'open' : 'closed');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        open: 'Open',
        closed: 'Closed',
      })
    })

    it('should extract all possible keys with a template string first argument', async () => {
      const sampleCode = `
        const isDone = true;

        t(\`state.\${isDone ? 'done' : 'notDone'}.title\`);
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        state: {
          done: {
            title: 'state.done.title',
          },
          notDone: {
            title: 'state.notDone.title',
          },
        },
      })
    })

    it('should extract keys from template string with numeric and boolean literals', async () => {
      const sampleCode = `
        const isFive = true;

        t(\`messages.\${isFive ? 5 : false}.title\`);
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        messages: {
          5: {
            title: 'messages.5.title',
          },
          false: {
            title: 'messages.false.title',
          },
        },
      })
    })

    it('should extract keys from template string with annotated variable', async () => {
      const sampleCode = `
        const state = 'pending';

        t(\`states.\${state satisfies 'pending' | 'finalized'}.description\`);
        t(\`states.\${state as 'baseball'}.description\`);
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        states: {
          pending: {
            description: 'states.pending.description',
          },
          finalized: {
            description: 'states.finalized.description',
          },
          baseball: {
            description: 'states.baseball.description',
          },
        },
      })
    })

    it('should extract all possible keys with nested expressions', async () => {
      const sampleCode = `
        const test = false;
        const state = 'unknown';

        t(test ? \`state.\${state === 'final' ? 'finalized' : \`\${state === 'pending' ? 'pending' : 'unknown'}\`}.title\` : 'state.test.title');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        state: {
          finalized: {
            title: 'state.finalized.title',
          },
          pending: {
            title: 'state.pending.title',
          },
          test: {
            title: 'state.test.title',
          },
          unknown: {
            title: 'state.unknown.title',
          },
        },
      })
    })

    it('should correctly handle empty strings in template literal', async () => {
      const sampleCode = `
        const hasProducts = false;
        const isAvailable = true;

        t(\`section.intro.header.marketing\${isAvailable ? '.available' : ''}\`)
        t(\`section.intro.header.\${
                  hasProducts ? 'products' : 'no-products'
              }\${isAvailable ? '.available' : ''}\`)
        `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract({ ...mockConfig, extract: { ...mockConfig.extract, keySeparator: false, } })
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        'section.intro.header.marketing': 'section.intro.header.marketing',
        'section.intro.header.marketing.available': 'section.intro.header.marketing.available',
        'section.intro.header.no-products': 'section.intro.header.no-products',
        'section.intro.header.no-products.available': 'section.intro.header.no-products.available',
        'section.intro.header.products': 'section.intro.header.products',
        'section.intro.header.products.available': 'section.intro.header.products.available',
      })
    })

    it('should extract keys from t() calls inside array.map in JSX', async () => {
      const sampleCode = `
        function MappedComponent() {
          const { t } = useTranslation('test');
          return (
            <>
              {t('one', '1')}
              {["two"].map((number, index) => (
                <div key={index}>
                  {t('two', '2')}
                </div>
              ))}
              {t('three', '3')}
            </>
          )
        }
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const config = { ...mockConfig, extract: { ...mockConfig.extract, functions: ['t'], useTranslationNames: ['useTranslation'] } }

      const results = await extract(config)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/test.json'))

      expect(file).toBeDefined()
      expect(file!.newTranslations).toEqual({
        one: '1',
        two: '2',
        three: '3',
      })
    })

    it('should handle custom hook with configurable namespace and keyPrefix argument positions', async () => {
      const sampleCode = `
        const { t } = loadPageTranslations(
          'en', // 0: locale (ignored)
          'custom-ns', // 1: namespace
          { keyPrefix: 'deep.prefix' } // 2: options object with keyPrefix
        );

        t('myKey', 'My Value'); // Should be extracted as 'deep.prefix.myKey' into the 'custom-ns' namespace
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      // Create a specific config for this test with the new custom hook configuration
      const customHookConfig: I18nextToolkitConfig = {
        ...mockConfig,
        extract: {
          ...mockConfig.extract,
          // Define the custom hook and its argument positions
          useTranslationNames: [
            'useTranslation', // Keep the default for other tests
            {
              name: 'loadPageTranslations',
              nsArg: 1,       // Namespace is the 2nd argument (index 1)
              keyPrefixArg: 2 // Options object is the 3rd argument (index 2)
            }
          ]
        }
      }

      const results = await extract(customHookConfig)

      // Find the generated file for our custom namespace
      const customNsFile = results.find(r => pathEndsWith(r.path, '/locales/en/custom-ns.json'))

      expect(customNsFile).toBeDefined()
      expect(customNsFile!.newTranslations).toEqual({
        deep: {
          prefix: {
            myKey: 'My Value',
          },
        },
      })
    })

    it('should handle custom async hook with configurable namespace and keyPrefix argument positions', async () => {
      const sampleCode = `
        const { t } = await loadPageTranslations(
          'en', // 0: locale (ignored)
          'custom-ns', // 1: namespace
          { keyPrefix: 'deep.prefix' } // 2: options object with keyPrefix
        );

        t('myKey', 'My Value'); // Should be extracted as 'deep.prefix.myKey' into the 'custom-ns' namespace
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      // Create a specific config for this test with the new custom hook configuration
      const customHookConfig: I18nextToolkitConfig = {
        ...mockConfig,
        extract: {
          ...mockConfig.extract,
          // Define the custom hook and its argument positions
          useTranslationNames: [
            'useTranslation', // Keep the default for other tests
            {
              name: 'loadPageTranslations',
              nsArg: 1,       // Namespace is the 2nd argument (index 1)
              keyPrefixArg: 2 // Options object is the 3rd argument (index 2)
            }
          ]
        }
      }

      const results = await extract(customHookConfig)

      // Find the generated file for our custom namespace
      const customNsFile = results.find(r => pathEndsWith(r.path, '/locales/en/custom-ns.json'))

      expect(customNsFile).toBeDefined()
      expect(customNsFile!.newTranslations).toEqual({
        deep: {
          prefix: {
            myKey: 'My Value',
          },
        },
      })
    })

    it('should handle custom async hook with direct assignment and selector API', async () => {
      const sampleCode = `
        let t = await getServerT('auth.signin', {
          keyPrefix: 'page.submissionErrors',
        });

        const error = t(($) => $.invalidEmailError);
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const customHookConfig: I18nextToolkitConfig = {
        ...mockConfig,
        extract: {
          ...mockConfig.extract,
          useTranslationNames: [
            'useTranslation',
            {
              name: 'getServerT',
              nsArg: 0,
              keyPrefixArg: 1,
            },
          ],
        },
      }

      const results = await extract(customHookConfig)
      const authFile = results.find(r => pathEndsWith(r.path, '/locales/en/auth.signin.json'))

      // This test will fail before the fix because `authFile` will be undefined.
      expect(authFile).toBeDefined()
      expect(authFile!.newTranslations).toEqual({
        page: {
          submissionErrors: {
            invalidEmailError: 'invalidEmailError',
          },
        },
      })
    })
  })

  describe('getFixedT support', () => {
    it('should handle keyPrefix from getFixedT', async () => {
      const sampleCode = `
        const t = i18next.getFixedT(null, null, 'user.account');
        const text = t('changePassword.title'); // -> user.account.changePassword.title
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        user: {
          account: {
            changePassword: {
              title: 'changePassword.title',
            },
          },
        },
      })
    })

    it('should handle a fixed namespace from getFixedT', async () => {
      const sampleCode = `
        const common_t = i18next.getFixedT(null, 'common');
        common_t('button.save'); // -> goes to 'common' namespace
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))

      expect(commonFile).toBeDefined()
      expect(commonFile!.newTranslations).toEqual({ button: { save: 'button.save' } })
    })

    it('should handle both a fixed namespace and keyPrefix', async () => {
      const sampleCode = `
        const t = i18next.getFixedT('en', 'common', 'forms.user');
        t('name'); // -> common:forms.user.name
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))

      expect(commonFile).toBeDefined()
      expect(commonFile!.newTranslations).toEqual({
        forms: {
          user: {
            name: 'name',
          },
        },
      })
    })

    it('should resolve namespace and keyPrefix passed as const identifiers', async () => {
      const sampleCode = `
        const MY_NAMESPACE = 'common';
        const MY_PREFIX = 'forms.user';
        const t = i18next.getFixedT('en', MY_NAMESPACE, MY_PREFIX);
        t('name');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))

      expect(commonFile).toBeDefined()
      expect(commonFile!.newTranslations).toEqual({
        forms: {
          user: {
            name: 'name',
          },
        },
      })
    })
  })

  describe('selector api', () => {
    it('should handle mixed dot and bracket notation in selectors', async () => {
      const sampleCode = "t($ => $.app['title'].main)"
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))
      expect(file!.newTranslations).toEqual({ app: { title: { main: 'app.title.main' } } })
    })

    it('should handle block bodies and keySeparator: false', async () => {
      const sampleCode = `
        // Using a block body in the selector
        t($ => { return $.app.title.main; });
      `
      // Configure for flat keys (keySeparator: false)
      const flatKeyConfig = {
        ...mockConfig,
        extract: { ...mockConfig.extract, keySeparator: false },
      }
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      // @ts-ignore
      const results = await extract(flatKeyConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      // The key should be extracted as a single flat string
      expect(file!.newTranslations).toEqual({
        'app.title.main': 'app.title.main',
      })
    })

    it('should handle selector API used inside Trans props', async () => {
      const sampleCode = `
        import { Trans, useTranslation } from 'react-i18next';

        function MyComponent() {
          const { t } = useTranslation();
          return (
            <Trans i18nKey="myKey">
              Hello <strong title={t($ => $.tooltips.save)}>World</strong>
            </Trans>
          );
        }
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(file).toBeDefined()

      // The serializer extracts the content ("Hello <strong>World</strong>") for the defaultValue
      // and separately extracts the key from the title attribute.
      expect(file!.newTranslations).toEqual({
        myKey: 'Hello <1>World</1>',
        tooltips: {
          save: 'tooltips.save',
        },
      })
    })

    it('should respect keyPrefix when using selector API', async () => {
      const sampleCode = `
        import { useTranslation } from 'react-i18next';

        function MyComponent() {
          const { t } = useTranslation(undefined, {
            keyPrefix: 'my.nested.scope',
          });

          return (
            <SomeComponent
              title={t(($) => $.foo)}
            />
          )
        }
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(file).toBeDefined()
      expect(file!.newTranslations).toEqual({
        my: {
          nested: {
            scope: {
              foo: 'foo',
            },
          },
        },
      })
    })

    it('should resolve dynamic bracket notation in selectors from typed variables', async () => {
      const sampleCode = `
        const field: "name" | "age" = "name";
        t(($) => $.table.columns[field]);
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(file).toBeDefined()
      expect(file!.newTranslations).toEqual({
        table: {
          columns: {
            name: 'table.columns.name',
            age: 'table.columns.age',
          },
        },
      })
    })

    it('should resolve dynamic bracket notation in selectors from const values', async () => {
      const sampleCode = `
        const field = "name";
        t(($) => $.table.columns[field]);
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(file).toBeDefined()
      expect(file!.newTranslations).toEqual({
        table: {
          columns: {
            name: 'table.columns.name',
          },
        },
      })
    })

    it('should resolve dynamic bracket notation when field is a function parameter with type annotation', async () => {
      const sampleCode = `
        function renderColumn(field: "name" | "age") {
          return t(($) => $.table.columns[field]);
        }
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(file).toBeDefined()
      expect(file!.newTranslations).toEqual({
        table: {
          columns: {
            name: 'table.columns.name',
            age: 'table.columns.age',
          },
        },
      })
    })

    it('should still return nothing for completely unresolvable dynamic bracket notation', async () => {
      // The function has an explicit `: string` return type annotation — we
      // respect explicit annotations authoritatively and do NOT fall back to
      // body inference in that case, so the bracket access is genuinely
      // unresolvable and no keys are extracted.
      const sampleCode = `
        function getField(): string { return Math.random() > 0.5 ? "a" : "b"; }
        t(($) => $.table.columns[getField()]);
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      // No keys extracted means no translation file generated
      expect(file).toBeUndefined()
    })

    it('should resolve dynamic bracket notation from a function whose body returns a literal union (no annotation)', async () => {
      // Without an explicit return annotation, TS infers getField's return type
      // as `"a" | "b"`. The extractor now mirrors that inference and expands
      // the selector bracket into both possibilities.
      const sampleCode = `
        function getField() { return Math.random() > 0.5 ? "a" : "b"; }
        t(($) => $.table.columns[getField()]);
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(file).toBeDefined()
      expect(file!.newTranslations).toEqual({
        table: {
          columns: {
            a: 'table.columns.a',
            b: 'table.columns.b',
          },
        },
      })
    })

    it('should extract both branches of a ternary selector body (#247)', async () => {
      const sampleCode = `
        function Note({ isPinned }: { isPinned: boolean }) {
          return t(($) => (isPinned ? $.notes.unpinned : $.notes.pinned));
        }
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(file).toBeDefined()
      expect(file!.newTranslations).toEqual({
        notes: {
          pinned: 'notes.pinned',
          unpinned: 'notes.unpinned',
        },
      })
    })

    it('should extract both sides of a logical-or / nullish-coalesce / logical-and selector body (#247)', async () => {
      const sampleCode = `
        t(($) => $.a.primary || $.a.fallback);
        t(($) => $.b.primary ?? $.b.fallback);
        t(($) => cond && $.c.gated);
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(file).toBeDefined()
      expect(file!.newTranslations).toEqual({
        a: { primary: 'a.primary', fallback: 'a.fallback' },
        b: { primary: 'b.primary', fallback: 'b.fallback' },
        c: { gated: 'c.gated' },
      })
    })

    it('should extract nested ternary branches in selector bodies (#247)', async () => {
      const sampleCode = `
        t(($) => cond1 ? $.one : (cond2 ? $.two : $.three));
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(file).toBeDefined()
      expect(file!.newTranslations).toEqual({
        one: 'one',
        two: 'two',
        three: 'three',
      })
    })

    // i18next-cli #256: extractor must mirror i18next runtime v25.8.19's
    // selector rule. With useTranslation([nsA, nsB, ...]), a selector path
    // whose first segment matches a *secondary* namespace must route to that
    // namespace's file. Primary-prefixed paths and unrelated leading segments
    // stay flat in the primary namespace.
    describe('multi-namespace selector routing (#256)', () => {
      it('routes selector secondary-ns prefix to that namespace file', async () => {
        const sampleCode = `
          import { useTranslation } from 'react-i18next';
          function C() {
            const { t } = useTranslation(['auth', 'validation']);
            return [
              t($ => $.login['Welcome Back!']),                  // primary 'auth' (flat)
              t($ => $.validation.email['An email is required']) // secondary 'validation'
            ];
          }
        `
        vol.fromJSON({ '/src/App.tsx': sampleCode })

        const config: I18nextToolkitConfig = {
          locales: ['en', 'de'],
          extract: {
            input: ['src/**/*.{ts,tsx}'],
            output: 'locales/{{language}}/{{namespace}}.json',
            functions: ['t'],
            defaultNS: 'translation',
            nsSeparator: ':',
          },
        }
        const results = await extract(config)

        const authFile = results.find(r => pathEndsWith(r.path, '/locales/en/auth.json'))
        const validationFile = results.find(r => pathEndsWith(r.path, '/locales/en/validation.json'))

        expect(authFile).toBeDefined()
        expect(validationFile).toBeDefined()
        expect(authFile!.newTranslations).toEqual({
          login: { 'Welcome Back!': 'login.Welcome Back!' },
        })
        expect(validationFile!.newTranslations).toEqual({
          email: { 'An email is required': 'email.An email is required' },
        })
      })

      it('does NOT route a primary-prefixed selector path (regression #2405)', async () => {
        // useTranslation('config') as a single string: $.common.name means a
        // literal key "common.name" inside config, not a switch to a "common"
        // namespace. With single-ns scope no rewrite should fire.
        const sampleCode = `
          import { useTranslation } from 'react-i18next';
          function C() {
            const { t } = useTranslation('config');
            return t($ => $.common.name);
          }
        `
        vol.fromJSON({ '/src/App.tsx': sampleCode })

        const config: I18nextToolkitConfig = {
          locales: ['en', 'de'],
          extract: {
            input: ['src/**/*.{ts,tsx}'],
            output: 'locales/{{language}}/{{namespace}}.json',
            functions: ['t'],
            defaultNS: 'translation',
            nsSeparator: ':',
          },
        }
        const results = await extract(config)

        const configFile = results.find(r => pathEndsWith(r.path, '/locales/en/config.json'))
        const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))

        expect(configFile).toBeDefined()
        expect(commonFile).toBeUndefined()
        expect(configFile!.newTranslations).toEqual({
          common: { name: 'common.name' },
        })
      })

      it('does NOT route selector when leading segment is the primary in a multi-ns scope', async () => {
        const sampleCode = `
          import { useTranslation } from 'react-i18next';
          function C() {
            const { t } = useTranslation(['auth', 'validation']);
            return t($ => $.auth.someFlatKey);
          }
        `
        vol.fromJSON({ '/src/App.tsx': sampleCode })

        const config: I18nextToolkitConfig = {
          locales: ['en', 'de'],
          extract: {
            input: ['src/**/*.{ts,tsx}'],
            output: 'locales/{{language}}/{{namespace}}.json',
            functions: ['t'],
            defaultNS: 'translation',
            nsSeparator: ':',
          },
        }
        const results = await extract(config)

        const authFile = results.find(r => pathEndsWith(r.path, '/locales/en/auth.json'))
        expect(authFile).toBeDefined()
        // Path stays flat under primary 'auth' — `auth` was the bound primary
        // and is not re-routed. Mirrors i18next selector.js exclusion of
        // path[0] === namespaces[0].
        expect(authFile!.newTranslations).toEqual({
          auth: { someFlatKey: 'auth.someFlatKey' },
        })
      })

      it('honors a custom nsSeparator when rewriting', async () => {
        const sampleCode = `
          import { useTranslation } from 'react-i18next';
          function C() {
            const { t } = useTranslation(['auth', 'validation']);
            return t($ => $.validation.email);
          }
        `
        vol.fromJSON({ '/src/App.tsx': sampleCode })

        const config: I18nextToolkitConfig = {
          locales: ['en', 'de'],
          extract: {
            input: ['src/**/*.{ts,tsx}'],
            output: 'locales/{{language}}/{{namespace}}.json',
            functions: ['t'],
            defaultNS: 'translation',
            nsSeparator: '|',
          },
        }
        const results = await extract(config)

        const validationFile = results.find(r => pathEndsWith(r.path, '/locales/en/validation.json'))
        expect(validationFile).toBeDefined()
        expect(validationFile!.newTranslations).toEqual({
          email: 'email',
        })
      })
    })

    // i18next's `enableSelector: 'strict'` (≥ 26.1.0) drops the flattened-primary
    // form: every selector path starts with an explicit namespace, primary or
    // secondary. The extractor mirrors this when `config.types.enableSelector`
    // is `'strict'` — leading-ns rewriting applies uniformly, including primary
    // and single-ns hooks.
    describe('strict selector mode (types.enableSelector: "strict")', () => {
      const strictConfig = (overrides: Partial<I18nextToolkitConfig['extract']> = {}): I18nextToolkitConfig => ({
        locales: ['en', 'de'],
        extract: {
          input: ['src/**/*.{ts,tsx}'],
          output: 'locales/{{language}}/{{namespace}}.json',
          functions: ['t'],
          defaultNS: 'translation',
          nsSeparator: ':',
          ...overrides,
        },
        types: {
          input: ['locales/en/*.json'],
          output: 'src/types/i18next.d.ts',
          resourcesFile: 'src/types/resources.d.ts',
          enableSelector: 'strict',
        },
      })

      it('routes primary-prefixed selector path to the primary namespace (multi-ns hook)', async () => {
        const sampleCode = `
          import { useTranslation } from 'react-i18next';
          function C() {
            const { t } = useTranslation(['auth', 'validation']);
            return t($ => $.auth.login['Welcome Back!']);
          }
        `
        vol.fromJSON({ '/src/App.tsx': sampleCode })
        const results = await extract(strictConfig())

        const authFile = results.find(r => pathEndsWith(r.path, '/locales/en/auth.json'))
        expect(authFile).toBeDefined()
        // Strict mode strips the primary 'auth' prefix and routes the rest
        // into auth.json — opposite of default mode's "leave flat".
        expect(authFile!.newTranslations).toEqual({
          login: { 'Welcome Back!': 'login.Welcome Back!' },
        })
      })

      it('routes single-ns hook selector path with explicit ns prefix', async () => {
        const sampleCode = `
          import { useTranslation } from 'react-i18next';
          function C() {
            const { t } = useTranslation('only');
            return t($ => $.only.deeply.nested);
          }
        `
        vol.fromJSON({ '/src/App.tsx': sampleCode })
        const results = await extract(strictConfig())

        const onlyFile = results.find(r => pathEndsWith(r.path, '/locales/en/only.json'))
        expect(onlyFile).toBeDefined()
        // Strict mode synthesizes ['only'] from defaultNs and strips the prefix.
        expect(onlyFile!.newTranslations).toEqual({
          deeply: { nested: 'deeply.nested' },
        })
      })

      it('still routes secondary-prefixed selector in multi-ns hook', async () => {
        const sampleCode = `
          import { useTranslation } from 'react-i18next';
          function C() {
            const { t } = useTranslation(['auth', 'validation']);
            return t($ => $.validation.email);
          }
        `
        vol.fromJSON({ '/src/App.tsx': sampleCode })
        const results = await extract(strictConfig())

        const file = results.find(r => pathEndsWith(r.path, '/locales/en/validation.json'))
        expect(file).toBeDefined()
        expect(file!.newTranslations).toEqual({ email: 'email' })
      })

      it('leaves the path alone when first segment is not in the ns list', async () => {
        // Strict mode is namespace-list-driven. An unrelated leading segment
        // stays flat (the user gets a missing key in primary as a signal).
        const sampleCode = `
          import { useTranslation } from 'react-i18next';
          function C() {
            const { t } = useTranslation(['auth', 'validation']);
            return t($ => $.unknown.foo);
          }
        `
        vol.fromJSON({ '/src/App.tsx': sampleCode })
        const results = await extract(strictConfig())

        const authFile = results.find(r => pathEndsWith(r.path, '/locales/en/auth.json'))
        expect(authFile).toBeDefined()
        expect(authFile!.newTranslations).toEqual({
          unknown: { foo: 'unknown.foo' },
        })
      })
    })
  })

  describe('key fallbacks', () => {
    it('should extract all static keys from an array', async () => {
      const sampleCode = `
        t(['key.primary', 'key.fallback'], 'The fallback value');
        // This one has a dynamic key that will be ignored, but a static fallback that will be extracted
        t([errorKey, 'error.unspecific']);
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })
      const results = await extract(mockConfig)
      const file = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(file).toBeDefined()
      expect(file!.newTranslations).toEqual({
        key: {
          // The first key's default value is itself
          primary: 'key.primary',
          // The second key gets the explicit default value
          fallback: 'The fallback value',
        },
        error: {
          // The static fallback key is correctly extracted
          unspecific: 'error.unspecific',
        },
      })
    })
  })

  describe('plurals', () => {
    it('should extract plural-specific default values (e.g., defaultValue_other)', async () => {
      const sampleCode = `
        t('DogCount', {
          count: 5,
          defaultValue_other: "{{count}} dogs",
          defaultValue: "{{count}} dog"
        });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        DogCount_one: '{{count}} dog', // From generic defaultValue
        DogCount_other: '{{count}} dogs', // From specific defaultValue_other
      })
    })

    it('should use base key for languages with only "other" plural category (e.g., ja)', async () => {
      const sampleCode = `
        t('key', { count: 5 });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const jaConfig: I18nextToolkitConfig = {
        ...mockConfig,
        locales: ['ja'],
        extract: {
          ...mockConfig.extract,
          primaryLanguage: 'ja',
        },
      }

      const results = await extract(jaConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/ja/translation.json'))

      expect(translationFile).toBeDefined()
      // For languages with only the "other" plural category, prefer the base key instead of "key_other"
      expect(translationFile!.newTranslations).toEqual({
        key: 'key',
      })
    })

    it('should expand base plural keys emitted for primary single-"other" language into secondary locales (e.g., ja -> en)', async () => {
      const sampleCode = `
        t('key', { count: 5 });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const configJaEn: I18nextToolkitConfig = {
        ...mockConfig,
        locales: ['ja', 'en'],
        extract: {
          ...mockConfig.extract,
          primaryLanguage: 'ja',
          secondaryLanguages: ['en'],
        },
      }

      const results = await extract(configJaEn)
      const jaFile = results.find(r => pathEndsWith(r.path, '/locales/ja/translation.json'))
      const enFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(jaFile).toBeDefined()
      expect(enFile).toBeDefined()

      // Primary (ja) is single-"other" so extractor emits base key
      expect(jaFile!.newTranslations).toEqual({ key: 'key' })

      // Secondary (en) should expand the base key into English plural variants
      expect(enFile!.newTranslations).toEqual({
        key_one: 'key',
        key_other: 'key',
      })
    })

    it('should detect plural when options object uses shorthand property for count (shorthand { count })', async () => {
      const sampleCode = `
        let someVar = 3;
        let count = 2;

        // shorthand property for count should be treated like { count: count }
        t('brokenExtraction', { count });
        // explicit form for comparison
        t('validExtraction', { count: someVar });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        brokenExtraction_one: 'brokenExtraction',
        brokenExtraction_other: 'brokenExtraction',
        validExtraction_one: 'validExtraction',
        validExtraction_other: 'validExtraction',
      })
    })

    it('should generate all required keys for languages with multiple plural forms (e.g., Arabic)', async () => {
      const sampleCode = `
        t('item', {
          count: 5,
          defaultValue_other: "{{count}} items",
          defaultValue_two: "two items",
          defaultValue_many: "many items",
          defaultValue: "{{count}} item"
        });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      // Create a specific config for this test with 'ar' as the primary language
      const arabicConfig: I18nextToolkitConfig = {
        ...mockConfig,
        locales: ['ar'], // Set locales to only include Arabic for this test
        extract: {
          ...mockConfig.extract,
          primaryLanguage: 'ar', // This is the key change
        },
      }

      const results = await extract(arabicConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/ar/translation.json'))

      expect(translationFile).toBeDefined()

      // Arabic has 6 plural forms: zero, one, two, few, many, other
      // The extractor should generate a key for each one.
      expect(translationFile!.newTranslations).toEqual({
        item_zero: '{{count}} items',
        item_one: '{{count}} item',
        item_two: 'two items',
        item_few: '{{count}} items',
        item_many: 'many items',
        item_other: '{{count}} items',
      })
    })

    it('should generate ordinal plural keys when ordinal: true is used', async () => {
      const sampleCode = `
        t('place', {
          count: 1,
          ordinal: true,
          defaultValue_ordinal_one: "{{count}}st place",
          defaultValue_ordinal_two: "{{count}}nd place",
          defaultValue_ordinal_few: "{{count}}rd place",
          defaultValue_ordinal_other: "{{count}}th place",
        });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()

      // For English, ordinal rules are 'one', 'two', 'few', 'other'
      expect(translationFile!.newTranslations).toEqual({
        place_ordinal_one: '{{count}}st place',
        place_ordinal_two: '{{count}}nd place',
        place_ordinal_few: '{{count}}rd place',
        place_ordinal_other: '{{count}}th place',
      })
    })

    it('should extract ordinal plural keys from a key with an _ordinal suffix', async () => {
      const sampleCode = `
      t('place_ordinal', {
        count: 1,
        // Test with specific default values for ordinal forms
        defaultValue_ordinal_one: "{{count}}st place",
        defaultValue_ordinal_other: "{{count}}th place",
      });
    `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()
      // English has 4 ordinal forms: one, two, few, other
      expect(translationFile!.newTranslations).toEqual({
        place_ordinal_one: '{{count}}st place', // specific default
        place_ordinal_two: '{{count}}th place', // fallback to _other
        place_ordinal_few: '{{count}}th place', // fallback to _other
        place_ordinal_other: '{{count}}th place',
      })
    })

    it('should combine context and plural variants', async () => {
      const sampleCode = `
        const test = true;

        t('state', {
          context: test ? 'test' : 'production',
          count: 2,
          defaultValue_one: "{{count}} car",
          defaultValue_other: "{{count}} cars",
        });
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        state_one: '{{count}} car',
        state_other: '{{count}} cars',
        state_test_one: '{{count}} car',
        state_test_other: '{{count}} cars',
        state_production_one: '{{count}} car',
        state_production_other: '{{count}} cars',
      })
    })

    it('should generate all Arabic plural forms when ar-SA is in locales with context', async () => {
      const sampleCode = `
        // t('options.option', { ns: 'common', context: 'MONTHS', count: 1 })
        // t('options.option', { ns: 'common', context: 'WEEKS', count: 1 })
        // t('options.option', { ns: 'common', context: 'DAYS', count: 1 })
      `

      vol.fromJSON({ '/src/App.tsx': sampleCode })

      // Include Arabic to trigger all plural forms
      const arabicConfig: I18nextToolkitConfig = {
        ...mockConfig,
        locales: ['en', 'ar-SA'], // Include Arabic
        extract: {
          ...mockConfig.extract,
        },
      }

      const results = await extract(arabicConfig)

      // Check English file - should only have English plural forms (one, other)
      const englishCommonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))
      expect(englishCommonFile).toBeDefined()
      expect(englishCommonFile!.newTranslations).toEqual({
        options: {
          // English only has 2 plural forms
          option_DAYS_one: 'options.option',
          option_DAYS_other: 'options.option',
          option_MONTHS_one: 'options.option',
          option_MONTHS_other: 'options.option',
          option_WEEKS_one: 'options.option',
          option_WEEKS_other: 'options.option',
          // Base forms
          option_one: 'options.option',
          option_other: 'options.option',
        },
      })

      // Check Arabic file - should have all 6 Arabic plural forms
      const arabicCommonFile = results.find(r => pathEndsWith(r.path, '/locales/ar-SA/common.json'))
      expect(arabicCommonFile).toBeDefined()
      expect(arabicCommonFile!.newTranslations).toEqual({
        options: {
          // Arabic has 6 plural forms: zero, one, two, few, many, other
          option_DAYS_zero: '',
          option_DAYS_one: '',
          option_DAYS_two: '',
          option_DAYS_few: '',
          option_DAYS_many: '',
          option_DAYS_other: '',
          option_MONTHS_zero: '',
          option_MONTHS_one: '',
          option_MONTHS_two: '',
          option_MONTHS_few: '',
          option_MONTHS_many: '',
          option_MONTHS_other: '',
          option_WEEKS_zero: '',
          option_WEEKS_one: '',
          option_WEEKS_two: '',
          option_WEEKS_few: '',
          option_WEEKS_many: '',
          option_WEEKS_other: '',
          // Base forms
          option_zero: '',
          option_one: '',
          option_two: '',
          option_few: '',
          option_many: '',
          option_other: '',
        },
      })
    })

    it('should generate all Arabic plural forms when ar-SA is in locales without context', async () => {
      const sampleCode = `
        // t('item', { count: 1 })
      `

      vol.fromJSON({ '/src/App.tsx': sampleCode })

      // Include Arabic to trigger all plural forms
      const arabicConfig: I18nextToolkitConfig = {
        ...mockConfig,
        locales: ['en', 'ar-SA'], // Include Arabic
      }

      const results = await extract(arabicConfig)

      // Check English file - should only have English plural forms
      const englishTranslationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))
      expect(englishTranslationFile).toBeDefined()
      expect(englishTranslationFile!.newTranslations).toEqual({
        // English only has 2 plural forms
        item_one: 'item',
        item_other: 'item',
      })

      // Check Arabic file - should have all 6 Arabic plural forms
      const arabicTranslationFile = results.find(r => pathEndsWith(r.path, '/locales/ar-SA/translation.json'))
      expect(arabicTranslationFile).toBeDefined()
      expect(arabicTranslationFile!.newTranslations).toEqual({
        // Arabic has 6 plural forms
        item_zero: '',
        item_one: '',
        item_two: '',
        item_few: '',
        item_many: '',
        item_other: '',
      })
    })

    it('should only generate English plural forms when only English is in locales', async () => {
      const sampleCode = `
        // t('item', { count: 1 })
      `

      vol.fromJSON({ '/src/App.tsx': sampleCode })

      // Only English
      const englishOnlyConfig: I18nextToolkitConfig = {
        ...mockConfig,
        locales: ['en'], // Only English
      }

      const results = await extract(englishOnlyConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()

      // Should only generate English plural forms
      expect(translationFile!.newTranslations).toEqual({
        item_one: 'item',
        item_other: 'item',
      })
    })

    it('should skip base plural forms when generateBasePluralForms is false and context is used', async () => {
      const sampleCode = `
        // t('options.option', { context: 'MONTHS', count: 1 })
        // t('options.option', { context: 'WEEKS', count: 1 })
        // t('options.option', { context: 'DAYS', count: 1 })
      `

      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const configWithDisabledBaseForms: I18nextToolkitConfig = {
        ...mockConfig,
        locales: ['en', 'ar-SA'], // Include Arabic to trigger all plural forms
        extract: {
          ...mockConfig.extract,
          generateBasePluralForms: false, // New option to disable base forms
        },
      }

      const results = await extract(configWithDisabledBaseForms)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()

      // Should only generate context-specific plural forms, no base forms
      expect(translationFile!.newTranslations).toEqual({
        options: {
          // Only context-specific forms
          option_DAYS_one: 'options.option',
          option_DAYS_other: 'options.option',
          option_MONTHS_one: 'options.option',
          option_MONTHS_other: 'options.option',
          option_WEEKS_one: 'options.option',
          option_WEEKS_other: 'options.option',
          // No base forms like option_one, option_other
        },
      })

      // Check Arabic file also only has context forms
      const arabicFile = results.find(r => pathEndsWith(r.path, '/locales/ar-SA/translation.json'))
      expect(arabicFile).toBeDefined()
      expect(arabicFile!.newTranslations).toEqual({
        options: {
          // Arabic context-specific forms (all 6 plural categories)
          option_DAYS_zero: '',
          option_DAYS_one: '',
          option_DAYS_two: '',
          option_DAYS_few: '',
          option_DAYS_many: '',
          option_DAYS_other: '',
          option_MONTHS_zero: '',
          option_MONTHS_one: '',
          option_MONTHS_two: '',
          option_MONTHS_few: '',
          option_MONTHS_many: '',
          option_MONTHS_other: '',
          option_WEEKS_zero: '',
          option_WEEKS_one: '',
          option_WEEKS_two: '',
          option_WEEKS_few: '',
          option_WEEKS_many: '',
          option_WEEKS_other: '',
          // No base forms
        },
      })
    })

    it('should still generate base plural forms when generateBasePluralForms is false but no context is used', async () => {
      const sampleCode = `
        // t('item', { count: 1 })
        // t('product', { count: 2 })
      `

      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const configWithDisabledBaseForms: I18nextToolkitConfig = {
        ...mockConfig,
        locales: ['en', 'ar-SA'],
        extract: {
          ...mockConfig.extract,
          generateBasePluralForms: false, // This should not affect keys without context
        },
      }

      const results = await extract(configWithDisabledBaseForms)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()

      // Should still generate base plural forms since no context is used
      expect(translationFile!.newTranslations).toEqual({
        item_one: 'item',
        item_other: 'item',
        product_one: 'product',
        product_other: 'product',
      })
    })

    it('should generate both base and context forms when generateBasePluralForms is true (default)', async () => {
      const sampleCode = `
        // t('options.option', { context: 'MONTHS', count: 1 })
      `

      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const configWithEnabledBaseForms: I18nextToolkitConfig = {
        ...mockConfig,
        extract: {
          ...mockConfig.extract,
          generateBasePluralForms: true, // Explicit true (this is the default)
        },
      }

      const results = await extract(configWithEnabledBaseForms)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()

      // Should generate both base and context forms
      expect(translationFile!.newTranslations).toEqual({
        options: {
          // Base forms
          option_one: 'options.option',
          option_other: 'options.option',
          // Context forms
          option_MONTHS_one: 'options.option',
          option_MONTHS_other: 'options.option',
        },
      })
    })

    it('should extract keys from a custom function with a member expression (i.e., i18n.t)', async () => {
      const sampleCode = `
    import i18n from '@/i18n';
    const message = i18n.t('A key from a member expression');
  `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const customConfig: I18nextToolkitConfig = {
        ...mockConfig,
        extract: {
          ...mockConfig.extract,
          keySeparator: false, // Use flat keys for simplicity
          // Explicitly tell the extractor to look for 'i18n.t'
          functions: ['t', 'i18n.t'],
        },
      }

      const results = await extract(customConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      // This test will fail before the fix because the key will not be found.
      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        'A key from a member expression': 'A key from a member expression',
      })
    })

    it('should handle wildcard patterns in the functions array to match suffixes', async () => {
      const sampleCode = `
      // These should all be matched by '*.t' or 't'
      t('key.simple');
      i18n.t('key.member');
      this._i18n.t('key.this');

      // This should be ignored
      ignoreThis('key.ignored');
    `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const customConfig: I18nextToolkitConfig = {
        ...mockConfig,
        extract: {
          ...mockConfig.extract,
          keySeparator: false,
          // Use a wildcard to match any function ending in '.t', plus the base 't'
          functions: ['*.t', 't'],
        },
      }

      const results = await extract(customConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        'key.simple': 'key.simple',
        'key.member': 'key.member',
        'key.this': 'key.this',
      })
    })

    it('should handle suffix wildcard patterns (e.g. "tProps.*") in the functions array', async () => {
      const sampleCode = `
      // These should be matched by 'tProps.*'
      tProps.label('Dashboard');
      tProps.title('Settings');

      // Plain 't' is still matched
      t('key.simple');

      // Deeper nesting should NOT be matched by 'tProps.*'
      tProps.nested.deep('key.ignored.nested');

      // A different object should be ignored
      other.label('key.ignored.other');
    `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const customConfig: I18nextToolkitConfig = {
        ...mockConfig,
        extract: {
          ...mockConfig.extract,
          keySeparator: false,
          functions: ['t', 'tProps.*'],
        },
      }

      const results = await extract(customConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        Dashboard: 'Dashboard',
        Settings: 'Settings',
        'key.simple': 'key.simple',
      })
    })

    it('should treat empty string context as "no context" like i18next does', async () => {
      const sampleCode = `
      const test = false;
      t('state.description', { context: test ? 'test' : '' });
    `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        state: {
          description: 'state.description',
          description_test: 'state.description',
        },
      })

      // Ensure there's no key with an underscore suffix (state.description_)
      expect(translationFile!.newTranslations.state).not.toHaveProperty('description_')
    })

    it('should not generate plural keys for the interval postProcessor (i18next-intervalPlural-postProcessor#229)', async () => {
      const sampleCode = `
        t('helperText_interval', { postProcess: 'interval', count: remaining })
        t('other_interval', { postProcess: ['interval'], count: remaining })
        t('greeting_interval', { context: 'formal', postProcess: 'interval', count: remaining })
        t('item', { postProcess: 'sprintf', count: remaining })
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        helperText_interval: 'helperText_interval',
        other_interval: 'other_interval',
        greeting_interval_formal: 'greeting_interval',
        item_one: 'item',
        item_other: 'item',
      })
    })

    it('should not generate plural keys for Trans with the interval postProcessor in tOptions', async () => {
      const sampleCode = `
        function App() {
          return (
            <div>
              <Trans i18nKey="items_interval" count={count} tOptions={{ postProcess: 'interval' }}>Items</Trans>
              <Trans i18nKey="things_interval" values={{ count }} tOptions={{ postProcess: ['interval'] }}>Things</Trans>
              <Trans i18nKey="item" count={count}>Item</Trans>
            </div>
          );
        }
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile!.newTranslations).toEqual({
        items_interval: 'Items',
        things_interval: 'Things',
        item_one: 'Item',
        item_other: 'Item',
      })
    })

    describe('disablePlurals', () => {
      it('should not generate plural keys when disablePlurals is true', async () => {
        const sampleCode = `
          // These calls have count but should not generate plural forms
          t('item', { count: 1, defaultValue: 'Item' })
          t('product', { count: 5, defaultValue: 'Product' })
          t('message', { count: 0 })

          // Context should still work normally
          t('friend', { context: 'male', defaultValue: 'Friend' })

          // But context + count should not generate plurals
          t('greeting', { context: 'formal', count: 2, defaultValue: 'Greeting' })
        `

        vol.fromJSON({ '/src/App.tsx': sampleCode })

        const configWithDisabledPlurals: I18nextToolkitConfig = {
          ...mockConfig,
          extract: {
            ...mockConfig.extract,
            disablePlurals: true, // Disable all plural generation
          },
        }

        const results = await extract(configWithDisabledPlurals)
        const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

        expect(translationFile).toBeDefined()

        // Should only generate base keys, no plural suffixes
        expect(translationFile!.newTranslations).toEqual({
          item: 'Item',
          product: 'Product',
          message: 'message',
          friend_male: 'Friend', // Context still works
          greeting_formal: 'Greeting', // Context works, but no plurals
        })
      })

      it('should not generate plural keys for Trans components when disablePlurals is true', async () => {
        const sampleCode = `
          function App() {
            return (
              <div>
                <Trans i18nKey="item" count={count}>Item</Trans>
                <Trans i18nKey="greeting" context="formal" count={count}>Greeting</Trans>
              </div>
            );
          }
        `

        vol.fromJSON({ '/src/App.tsx': sampleCode })

        const configWithDisabledPlurals: I18nextToolkitConfig = {
          ...mockConfig,
          extract: {
            ...mockConfig.extract,
            disablePlurals: true, // Disable all plural generation
          },
        }

        const results = await extract(configWithDisabledPlurals)
        const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

        expect(translationFile).toBeDefined()

        // Should only generate base keys, no plural suffixes
        expect(translationFile!.newTranslations).toEqual({
          item: 'Item',
          greeting_formal: 'Greeting', // Context works, but no plurals
        })
      })

      it('should not generate plural keys from comments when disablePlurals is true', async () => {
        const sampleCode = `
          // t('item.count', { count: 1, defaultValue: 'Item' })
          // t('user.messages', { count: 5 })
          // t('greeting.formal', { context: 'business', count: 2 })
        `

        vol.fromJSON({ '/src/App.tsx': sampleCode })

        const configWithDisabledPlurals: I18nextToolkitConfig = {
          ...mockConfig,
          extract: {
            ...mockConfig.extract,
            disablePlurals: true,
          },
        }

        const results = await extract(configWithDisabledPlurals)
        const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

        expect(translationFile).toBeDefined()

        // Should only generate base keys, no plural suffixes
        expect(translationFile!.newTranslations).toEqual({
          item: {
            count: 'Item',
          },
          user: {
            messages: 'user.messages',
          },
          greeting: {
            formal_business: 'greeting.formal', // Context works, no plurals
          },
        })
      })

      it('should respect generateBasePluralForms when disablePlurals is false (default behavior)', async () => {
        const sampleCode = `
          t('item', { count: 1, context: 'small' })
        `

        vol.fromJSON({ '/src/App.tsx': sampleCode })

        const configWithPluralsEnabled: I18nextToolkitConfig = {
          ...mockConfig,
          extract: {
            ...mockConfig.extract,
            disablePlurals: false, // Explicitly enable plurals (this is the default)
            generateBasePluralForms: false, // But disable base forms when context is present
          },
        }

        const results = await extract(configWithPluralsEnabled)
        const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

        expect(translationFile).toBeDefined()

        // Should generate context+plural combinations but not base plurals
        expect(translationFile!.newTranslations).toEqual({
          item_small_one: 'item',
          item_small_other: 'item',
        // No item_one, item_other because generateBasePluralForms is false
        })
      })

      it('should not generate plural keys when disablePlurals is true and first locale is single-other language (issue #212)', async () => {
        const sampleCode = `
          t('validation.warningsPresentBanner {{count}}', { found: 0, count: 0 })
        `

        vol.fromJSON({ '/src/App.tsx': sampleCode })

        // The bug: when many locales are configured and the first one is a single-"other"
        // language (like zh-CN), the QUICK PATH optimization triggers before the
        // disablePlurals check, adding hasCount: true and bypassing disablePlurals.
        const configWithManyLocales: I18nextToolkitConfig = {
          locales: ['zh-CN', 'zh-TW', 'cs', 'de', 'en-GB', 'en', 'es', 'fr', 'hu', 'it', 'ja', 'ko', 'pl', 'pt', 'ru'],
          extract: {
            ...mockConfig.extract,
            keySeparator: false,
            nsSeparator: false,
            disablePlurals: true,
            generateBasePluralForms: false,
          },
        }

        const results = await extract(configWithManyLocales)

        // Check Polish locale — it has multiple plural categories (one, few, many, other)
        // so it's the most likely to incorrectly generate plural suffixes
        const plFile = results.find(r => pathEndsWith(r.path, '/locales/pl/translation.json'))
        expect(plFile).toBeDefined()
        // Should only have the base key, NO plural suffixes
        expect(Object.keys(plFile!.newTranslations)).toEqual([
          'validation.warningsPresentBanner {{count}}',
        ])
        // No plural form keys should exist
        expect(Object.keys(plFile!.newTranslations).some(k => k.endsWith('_one') || k.endsWith('_few') || k.endsWith('_many') || k.endsWith('_other'))).toBe(false)

        // Also check zh-CN locale — should also not have plural suffixes
        const zhFile = results.find(r => pathEndsWith(r.path, '/locales/zh-CN/translation.json'))
        expect(zhFile).toBeDefined()
        expect(Object.keys(zhFile!.newTranslations)).toEqual([
          'validation.warningsPresentBanner {{count}}',
        ])

        // Check English locale too
        const enFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))
        expect(enFile).toBeDefined()
        expect(Object.keys(enFile!.newTranslations)).toEqual([
          'validation.warningsPresentBanner {{count}}',
        ])
      })

      it('should not generate plural keys when disablePlurals is true even with fewer locales starting with single-other language', async () => {
        const sampleCode = `
          t('item', { count: 5, defaultValue: 'Item' })
        `

        vol.fromJSON({ '/src/App.tsx': sampleCode })

        // Test with zh-CN as first locale but fewer languages
        const configWithZhFirst: I18nextToolkitConfig = {
          locales: ['zh-CN', 'en', 'pl'],
          extract: {
            ...mockConfig.extract,
            disablePlurals: true,
          },
        }

        const results = await extract(configWithZhFirst)

        // All locales should have just the base key with no plural forms
        for (const locale of ['zh-CN', 'en', 'pl']) {
          const file = results.find(r => pathEndsWith(r.path, `/locales/${locale}/translation.json`))
          expect(file).toBeDefined()
          expect(Object.keys(file!.newTranslations)).toEqual(['item'])
          // No plural form keys should exist
          expect(Object.keys(file!.newTranslations).some(k => k.endsWith('_one') || k.endsWith('_other'))).toBe(false)
        }
      })
    })
  })

  it('reproduces wrapping existing flat keys into "translation" when extracting', async () => {
    const sampleCode = '<Title>{t(\'settings.title\', \'The new settings title\')}</Title>'
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    // existing flat translations file
    vol.fromJSON({
      '/public/lang/en-GB.json': JSON.stringify({
        settings: { title: 'Settings' },
      }),
    })

    const config: I18nextToolkitConfig = {
      locales: ['en-GB'],
      extract: {
        input: ['src/**/*.{ts,tsx}'],
        output: 'public/lang/{{language}}.json',
        functions: ['t'],
        defaultNS: false,
        // user-provided defaultValue behavior from the report
        defaultValue: (lng: string, value: string) => {
          if (lng === 'en-GB') return value
          return `en: ${value}`
        },
        indentation: 2,
        sort: true,
      },
    }

    const results = await extract(config)
    const file = results.find(r => pathEndsWith(r.path, '/public/lang/en-GB.json'))

    expect(file).toBeDefined()

    // The reported bug: the extractor wraps the extracted keys inside a "translation" object,
    // replacing the previous flat structure. We assert that behavior to reproduce the issue.
    expect(file!.newTranslations).toEqual({
      settings: { title: 'The new settings title' },
    })
  })

  it('should extract keys from variables assigned string literals', async () => {
    const sampleCode = `
      const buttonKey = 'homepage_submit_button';
      t(buttonKey, 'Click');
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const results = await extract(mockConfig)
    const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

    expect(translationFile).toBeDefined()
    expect(translationFile!.newTranslations).toEqual({
      homepage_submit_button: 'Click',
    })
  })

  it('should extract keys referenced via object properties', async () => {
    const sampleCode = `
      const messages = {
        greeting: 'welcome_message',
        error: 'error_message'
      };
      t(messages.greeting, 'Hello');
      t(messages.error);
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const results = await extract(mockConfig)
    const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

    expect(translationFile).toBeDefined()
    expect(translationFile!.newTranslations).toEqual({
      welcome_message: 'Hello',
      error_message: 'error_message',
    })
  })

  it('should resolve template and string-concatenated keys when variables are local literals', async () => {
    const sampleCode = `
      const module = 'user';
      const action = 'create';
      t(\`\${module}_\${action}_success\`, 'Done');
      // also support binary concatenation
      t(module + '_' + action + '_failure', 'Fail');
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const results = await extract(mockConfig)
    const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

    expect(translationFile).toBeDefined()
    expect(translationFile!.newTranslations).toEqual({
      user_create_success: 'Done',
      user_create_failure: 'Fail',
    })
  })

  it('should NOT resolve keys from imported variables', async () => {
    const sampleCode = `
      import messages from './messages';
      t('present.key', 'Present');
      t(messages.greeting, 'Hello imported');
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const results = await extract(mockConfig)
    const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

    expect(translationFile).toBeDefined()
    // Only the literal key should be extracted; imported-based key must NOT be resolved
    expect(translationFile!.newTranslations).toEqual({
      present: { key: 'Present' },
    })
  })

  it('should NOT resolve keys assigned via later AssignmentExpression (not in initializer)', async () => {
    const sampleCode = `
      t('present', 'Present');
      t(lateKey, 'Should not resolve');
      let lateKey;
      lateKey = 'late_key';
      t(lateKey, 'Also should not resolve');
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const results = await extract(mockConfig)
    const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

    expect(translationFile).toBeDefined()
    // Only the literal present key is expected because `lateKey` was not initialized in the declarator.
    expect(translationFile!.newTranslations).toEqual({
      present: 'Present',
    })
  })

  it('should resolve keys when the variable declarator exists in the same block even if declared after use', async () => {
    const sampleCode = `
      t(declaredLater, 'Declared later');
      const declaredLater = 'later_key';
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const results = await extract(mockConfig)
    const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

    expect(translationFile).toBeDefined()
    // The extractor pre-scans block declarators and should resolve `declaredLater`.
    expect(translationFile!.newTranslations).toEqual({
      later_key: 'Declared later',
    })
  })

  it('should NOT resolve object properties whose values are non-string/non-static', async () => {
    const sampleCode = `
      const dynamic = getValue();
      const messages = { greeting: dynamic, error: 'error_message' };
      t(messages.greeting);
      t(messages.error, 'Error!');
      t('present', 'Present');
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const results = await extract(mockConfig)
    const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

    expect(translationFile).toBeDefined()
    // Only the static object property and literal should be extracted
    expect(translationFile!.newTranslations).toEqual({
      present: 'Present',
      error_message: 'Error!',
    })
  })

  it('should sort keys alphabetically when sort: true', async () => {
    const sampleCode = `
      t('account.list.item.Delete', 'Delete')
      t('account.list.item.Edit', 'Edit')
      t('account.list.item.confirmDelete', 'Are you sure you wish to delete {{fullName}}?')
      t('security.emailUpdate.cancel', 'Cancel')
      t('security.emailUpdate.confirmNewEmail', 'Confirm new email address')
      t('security.emailUpdate.emailUpdatedOn', 'You last updated your email on {{date}}.')
      t('security.emailUpdate.emailsMustMatch', 'Email addresses must match')
      t('security.emailUpdate.emailsUpdateLimit', 'Emails can only be updated once every 30 days.')
      t('security.emailUpdate.enterNewEmail', 'Enter a new email address')
      t('security.emailUpdate.enterPassword', 'Enter a password')
      t('security.emailUpdate.header', 'Email address')
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const configWithSort = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        // sort: true,
        sort: (a: ExtractedKey, b: ExtractedKey) => {
          // Simple string comparison - respects character codes (uppercase < lowercase)
          if (a.key < b.key) return -1
          if (a.key > b.key) return 1
          return 0
        }
      },
    }

    const results = await extract(configWithSort)
    const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

    expect(translationFile).toBeDefined()

    // Verify the structure is created correctly with case-insensitive sorting
    expect(translationFile!.newTranslations).toEqual({
      account: {
        list: {
          item: {
            Delete: 'Delete',
            Edit: 'Edit',
            confirmDelete: 'Are you sure you wish to delete {{fullName}}?',
          },
        },
      },
      security: {
        emailUpdate: {
          cancel: 'Cancel',
          confirmNewEmail: 'Confirm new email address',
          emailUpdatedOn: 'You last updated your email on {{date}}.',
          emailsMustMatch: 'Email addresses must match',
          emailsUpdateLimit: 'Emails can only be updated once every 30 days.',
          enterNewEmail: 'Enter a new email address',
          enterPassword: 'Enter a password',
          header: 'Email address',
        },
      },
    })

    // Verify that keys are in case-insensitive alphabetical order when serialized
    const serialized = JSON.stringify(translationFile!.newTranslations, null, 2)
    expect(serialized).toEqual(`{
  "account": {
    "list": {
      "item": {
        "Delete": "Delete",
        "Edit": "Edit",
        "confirmDelete": "Are you sure you wish to delete {{fullName}}?"
      }
    }
  },
  "security": {
    "emailUpdate": {
      "cancel": "Cancel",
      "confirmNewEmail": "Confirm new email address",
      "emailUpdatedOn": "You last updated your email on {{date}}.",
      "emailsMustMatch": "Email addresses must match",
      "emailsUpdateLimit": "Emails can only be updated once every 30 days.",
      "enterNewEmail": "Enter a new email address",
      "enterPassword": "Enter a password",
      "header": "Email address"
    }
  }
}`)
  })

  it('should extract keys from NewExpression (e.g., new TranslatedError())', async () => {
    const sampleCode = `
      new TranslatedError('error.notFound', 'Not found');
      new TranslatedError('error.unauthorized', 'Unauthorized');
    `
    vol.fromJSON({ '/src/App.tsx': sampleCode })

    const customConfig: I18nextToolkitConfig = {
      ...mockConfig,
      extract: {
        ...mockConfig.extract,
        keySeparator: false,
        functions: ['t', 'TranslatedError'],
      },
    }

    const results = await extract(customConfig)
    const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

    expect(translationFile).toBeDefined()
    expect(translationFile!.newTranslations).toEqual({
      'error.notFound': 'Not found',
      'error.unauthorized': 'Unauthorized',
    })
  })

  describe('colons in value', () => {
    it('should correctly extract fallback values containing colons', async () => {
      const sampleCode = `
        t('ExampleKeyOne', 'Example: Value');
        t('ExampleKeyTwo', 'Example:');
        t('ExampleKeyThree', 'No colon here');
        t('url', 'https://example.com');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        ExampleKeyOne: 'Example: Value',
        ExampleKeyTwo: 'Example:',
        ExampleKeyThree: 'No colon here',
        url: 'https://example.com',
      })
    })

    it('should correctly extract fallback values with colons when nsSeparator is enabled', async () => {
      const sampleCode = `
        t('key1', 'Value: with colon');
        t('key2', 'Value:');
        t('common:key3', 'Another: value');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const configWithNs = {
        ...mockConfig,
        extract: {
          ...mockConfig.extract,
          nsSeparator: ':',
        },
      }

      const results = await extract(configWithNs)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))
      const commonFile = results.find(r => pathEndsWith(r.path, '/locales/en/common.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        key1: 'Value: with colon',
        key2: 'Value:',
      })

      expect(commonFile).toBeDefined()
      expect(commonFile!.newTranslations).toEqual({
        key3: 'Another: value',
      })
    })

    it('should extract fallback values with multiple colons', async () => {
      const sampleCode = `
        t('time', '12:30:45');
        t('ratio', '16:9:4');
        t('label', 'Note: This is important: really');
        t('This is a wonderful day.');
        t('I am I. And you are you.');
        t('He said: Are you sure?');
      `
      vol.fromJSON({ '/src/App.tsx': sampleCode })

      const results = await extract(mockConfig)
      const translationFile = results.find(r => pathEndsWith(r.path, '/locales/en/translation.json'))

      expect(translationFile).toBeDefined()
      expect(translationFile!.newTranslations).toEqual({
        time: '12:30:45',
        ratio: '16:9:4',
        label: 'Note: This is important: really',
        'This is a wonderful day.': 'This is a wonderful day.',
        'I am I. And you are you.': 'I am I. And you are you.',
        'He said: Are you sure?': 'He said: Are you sure?'
      })
    })
  })
})
