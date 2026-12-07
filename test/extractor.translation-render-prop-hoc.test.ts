import { vol } from 'memfs'
import { vi, describe, it, expect, beforeEach } from 'vitest'
import { extract } from '../src/index'
import type { I18nextToolkitConfig } from '../src/index'
import { pathEndsWith } from './utils/path'

vi.mock('fs/promises', async () => {
  const memfs = await vi.importActual<typeof import('memfs')>('memfs')
  return memfs.fs.promises
})
vi.mock('glob', () => ({ glob: vi.fn() }))

const config: I18nextToolkitConfig = {
  locales: ['en'],
  extract: {
    input: ['src/**/*.{ts,tsx}'],
    output: 'locales/{{language}}/{{namespace}}.json',
    defaultNS: 'translation',
  },
}

async function extractFrom (code: string) {
  vol.fromJSON({ '/src/App.tsx': code })
  const results = await extract(config)
  const file = (ns: string) => results.find(r => pathEndsWith(r.path, `/locales/en/${ns}.json`))?.newTranslations
  return { orders: file('orders'), translation: file('translation'), common: file('common'), cart: file('cart') }
}

describe('extractor: namespace of react-i18next <Translation> and withTranslation (#378)', () => {
  beforeEach(async () => {
    vol.reset()
    vi.clearAllMocks()
    const { glob } = await import('glob')
    ;(glob as any).mockResolvedValue(['/src/App.tsx'])
  })

  describe('<Translation>', () => {
    it('binds the first parameter of the render function to ns, whatever its name', async () => {
      const { orders, translation } = await extractFrom(`
        import { Translation } from 'react-i18next'
        export const Hint = () => <Translation ns="orders">{(translate) => <p>{translate('hint', 'Orders appear here')}</p>}</Translation>
      `)
      expect(orders).toEqual({ hint: 'Orders appear here' })
      expect(translation).toBeUndefined()
    })

    it('applies keyPrefix and the first namespace of an array', async () => {
      const { orders } = await extractFrom(`
        import { Translation } from 'react-i18next'
        export const A = () => <Translation ns={['orders', 'common']} keyPrefix="box">{(t) => t('title', 'Box')}</Translation>
      `)
      expect(orders).toEqual({ box: { title: 'Box' } })
    })

    it('reads ns and keyPrefix from constants', async () => {
      const { orders } = await extractFrom(`
        import { Translation } from 'next-i18next'
        const NS = 'orders'
        const PREFIX = 'box'
        export const A = () => <Translation ns={NS} keyPrefix={PREFIX}>{(t) => t('title', 'Box')}</Translation>
      `)
      expect(orders).toEqual({ box: { title: 'Box' } })
    })

    it('keeps an explicit namespace in the key and binds <Trans t={t}> inside the render function', async () => {
      const { orders, common } = await extractFrom(`
        import { Translation, Trans } from 'react-i18next'
        export const A = () => (
          <Translation ns="orders">
            {(t) => <>{t('hint', 'Hint')}{t('common:save', 'Save')}<Trans t={t} i18nKey="intro">Welcome back</Trans></>}
          </Translation>
        )
      `)
      expect(orders).toEqual({ hint: 'Hint', intro: 'Welcome back' })
      expect(common).toEqual({ save: 'Save' })
    })

    it('leaves a Translation component that is not react-i18next\'s alone', async () => {
      const { translation, orders } = await extractFrom(`
        const Translation = ({ children }) => children((k) => k)
        export const A = () => <Translation ns="orders">{(t) => t('hint', 'Hint')}</Translation>
      `)
      expect(translation).toEqual({ hint: 'Hint' })
      expect(orders).toBeUndefined()
    })

    it('does not read react-i18next\'s Translation as a Trans component, also when transComponents lists it', async () => {
      vol.fromJSON({
        '/src/App.tsx': `
          import { Translation } from 'react-i18next'
          export const Hint = () => <Translation ns="orders">{(t) => <p>{t('hint', 'Hint')}</p>}</Translation>
        `,
      })
      const results = await extract({ ...config, extract: { ...config.extract, transComponents: ['Trans', 'Translation'] } })
      const orders = results.find(r => pathEndsWith(r.path, '/locales/en/orders.json'))?.newTranslations
      expect(orders).toEqual({ hint: 'Hint' })
    })

    it('binds the render function without ns to the default namespace, as useTranslation() does', async () => {
      const { translation, cart } = await extractFrom(`
        import { Translation, useTranslation } from 'react-i18next'
        export const A = () => <Translation>{(translate) => translate('plain', 'Plain')}</Translation>
        export const Cart = () => {
          const { t } = useTranslation('cart')
          return <div>{t('checkout', 'Checkout')}<Translation>{(t) => t('inner', 'Inner')}</Translation></div>
        }
      `)
      expect(translation).toEqual({ plain: 'Plain', inner: 'Inner' })
      expect(cart).toEqual({ checkout: 'Checkout' })
    })
  })

  describe('withTranslation', () => {
    it('binds this.props.t and t from this.props in a class component, as in the react-i18next docs', async () => {
      const { orders, translation } = await extractFrom(`
        import React, { Component } from 'react'
        import { withTranslation } from 'react-i18next'

        class Orders extends Component {
          render () {
            const { t } = this.props
            return <div>{this.props.t('title', 'Your orders')}{t('empty', 'No orders yet')}</div>
          }
        }

        export default withTranslation(['orders', 'common'])(Orders)
      `)
      expect(orders).toEqual({ title: 'Your orders', empty: 'No orders yet' })
      expect(translation).toBeUndefined()
    })

    it('binds ({ t }), a renamed ({ t: tr }), props.t and a renamed t from props in function components', async () => {
      const { orders, translation } = await extractFrom(`
        import { withTranslation } from 'react-i18next'

        function Orders ({ t }) { return t('empty', 'No orders yet') }
        const Renamed = ({ t: tr }) => tr('renamed', 'Renamed')
        const Summary = (props) => props.t('summary', 'Summary')
        function Destructured (props) {
          const { t: translate } = props
          return translate('total', 'Total')
        }

        export const A = withTranslation('orders')(Renamed)
        export const B = withTranslation('orders')(Summary)
        export const C = withTranslation('orders')(Destructured)
        export default withTranslation('orders')(Orders)
      `)
      expect(orders).toEqual({ empty: 'No orders yet', renamed: 'Renamed', summary: 'Summary', total: 'Total' })
      expect(translation).toBeUndefined()
    })

    it('reads a file whose only call is through a renamed t', async () => {
      const { orders } = await extractFrom(`
        import { withTranslation } from 'react-i18next'
        const Renamed = ({ t: tr }) => tr('renamed', 'Renamed')
        export default withTranslation('orders')(Renamed)
      `)
      expect(orders).toEqual({ renamed: 'Renamed' })
    })

    it('applies keyPrefix and constants, and handles inline, memo and forwardRef components', async () => {
      const { orders } = await extractFrom(`
        import { memo, forwardRef } from 'react'
        import { withTranslation as withT } from 'react-i18next'

        const NS = 'orders'
        const Row = memo(({ t }) => <td>{t('total', 'Total')}</td>)
        const Field = forwardRef(({ t }, ref) => <input ref={ref} placeholder={t('search', 'Search')} />)

        export const WrappedRow = withT(NS, { keyPrefix: 'table' })(Row)
        export const WrappedField = withT(NS)(Field)
        export const Inline = withT('orders')(({ t }) => <p>{t('inline', 'Inline')}</p>)
      `)
      expect(orders).toEqual({ table: { total: 'Total' }, search: 'Search', inline: 'Inline' })
    })

    it('finds the component through connect(...)(...) and compose(...)', async () => {
      const { orders, cart, translation } = await extractFrom(`
        import { connect } from 'react-redux'
        import { compose } from 'redux'
        import { withTranslation } from 'react-i18next'

        const Orders = ({ t }) => t('empty', 'No orders yet')
        const Cart = ({ t }) => t('checkout', 'Checkout')
        const Badge = ({ t }) => t('badge', 'New')

        export const A = connect((state) => state)(withTranslation('orders')(Orders))
        export const B = compose(withTranslation('cart'), connect((state) => state))(Cart)
        export const C = withTranslation('orders')(connect((state) => state)(Badge))
      `)
      expect(orders).toEqual({ empty: 'No orders yet', badge: 'New' })
      expect(cart).toEqual({ checkout: 'Checkout' })
      expect(translation).toBeUndefined()
    })

    it('binds only t: not i18n, tReady or other props', async () => {
      const { orders, translation } = await extractFrom(`
        import { withTranslation } from 'react-i18next'

        function Orders (props) {
          const { t, i18n, tReady, onSave } = props
          onSave('draft')
          i18n.changeLanguage('de')
          return tReady ? t('empty', 'No orders yet') : null
        }

        export default withTranslation('orders')(Orders)
      `)
      expect(orders).toEqual({ empty: 'No orders yet' })
      expect(translation).toBeUndefined()
    })

    it('keeps the namespace of each component in a file, and leaves an unwrapped one alone', async () => {
      const { orders, cart, translation } = await extractFrom(`
        import { Component } from 'react'
        import { withTranslation } from 'react-i18next'

        class Orders extends Component {
          render () { return this.props.t('empty', 'No orders yet') }
        }
        class Cart extends Component {
          render () { return this.props.t('checkout', 'Checkout') }
        }
        class Other extends Component {
          render () { return this.props.t('other', 'Other') }
        }

        export const WrappedCart = withTranslation('cart')(Cart)
        export const PlainOther = Other
        export default withTranslation('orders')(Orders)
      `)
      expect(orders).toEqual({ empty: 'No orders yet' })
      expect(cart).toEqual({ checkout: 'Checkout' })
      expect(translation).toEqual({ other: 'Other' })
    })

    it('leaves the default namespace for withTranslation() without a namespace', async () => {
      const { translation, orders } = await extractFrom(`
        import { withTranslation } from 'react-i18next'
        const Orders = ({ t }) => <h2>{t('empty', 'No orders yet')}</h2>
        export default withTranslation()(Orders)
      `)
      expect(translation).toEqual({ empty: 'No orders yet' })
      expect(orders).toBeUndefined()
    })

    it('binds t destructured from props typed TFunction<ns>, also renamed, without withTranslation', async () => {
      const { orders, translation } = await extractFrom(`
        import type { TFunction } from 'i18next'
        export const A = (props: { t: TFunction<'orders'> }) => { const { t } = props; return t('a', 'A') }
        export const B = (props: { t: TFunction<'orders'> }) => { const { t: tr } = props; return tr('b', 'B') }
      `)
      expect(orders).toEqual({ a: 'A', b: 'B' })
      expect(translation).toBeUndefined()
    })

    it('binds a renamed t prop of withTranslation() without a namespace', async () => {
      const { translation } = await extractFrom(`
        import { withTranslation } from 'react-i18next'
        export default withTranslation()(({ t: tr }) => <h2>{tr('empty', 'No orders yet')}</h2>)
      `)
      expect(translation).toEqual({ empty: 'No orders yet' })
    })
  })
})
