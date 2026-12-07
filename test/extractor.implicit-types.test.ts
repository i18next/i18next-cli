import { vol } from 'memfs'
import { vi, describe, it, expect, beforeEach } from 'vitest'
import { glob } from 'glob'
import { findKeys } from '../src/index'

vi.mock('fs/promises', async () => {
  const memfs = await vi.importActual<typeof import('memfs')>('memfs')
  return memfs.fs.promises
})

vi.mock('glob', () => ({ glob: vi.fn() }))

const keysOf = async (code: string) => {
  vol.fromJSON({ '/src/app.ts': code })
  vi.mocked(glob).mockResolvedValue(['/src/app.ts'])
  const { allKeys } = await findKeys({
    locales: ['en'],
    extract: { input: ['src/**/*.ts'], output: 'locales/{{language}}/{{namespace}}.json', functions: ['t'] },
  })
  return [...allKeys.values()].map(k => k.key).sort()
}

describe('extractor: types inferred from function returns and derived types (#298)', () => {
  beforeEach(() => {
    vol.reset()
  })

  it('resolves a member of a union of object types returned by a function', async () => {
    expect(await keysOf(`
      type Duck = { type: 'DUCK', fly: true; swim: true }
      type Dog = { type: 'DOG', swim: true }
      type Animal = Duck | Dog
      const getAnimal = (): Animal => ({ type: 'DOG', swim: true })
      const animal = getAnimal()
      t(\`animal.\${animal.type}\`)
      t(\`direct.\${getAnimal().type}\`)
    `)).toEqual(['animal.DOG', 'animal.DUCK', 'direct.DOG', 'direct.DUCK'])
  })

  it('instantiates generic object types and follows the value through variables', async () => {
    expect(await keysOf(`
      type AnimalType = 'DUCK' | 'DOG'
      type AnimalBase<T extends AnimalType> = { type: T }
      type Duck = AnimalBase<'DUCK'> & { fly: true; swim: true }
      type Dog = AnimalBase<'DOG'> & { swim: true }
      type Animal = Duck | Dog
      function getAnimal (): Animal { return { type: 'DOG', swim: true } }
      const animal = getAnimal()
      const animalType = animal.type
      const { type } = getAnimal()
      const bare: AnimalBase = animal
      t(\`var.\${animalType}\`)
      t(\`destructured.\${type}\`)
      t(\`bare.\${bare.type}\`)
    `)).toEqual(['bare.DOG', 'bare.DUCK', 'destructured.DOG', 'destructured.DUCK', 'var.DOG', 'var.DUCK'])
  })

  it('resolves (typeof X)[keyof typeof X] and elements of an array', async () => {
    expect(await keysOf(`
      const COLOR = { BLUE: 'BLUE', YELLOW: 'YELLOW' } as const
      type Color = (typeof COLOR)[keyof typeof COLOR]
      const colors: Color[] = ['BLUE', 'YELLOW']
      for (let i = 0; i < colors.length; i++) {
        const typed: Color = colors[i]
        const inferred = colors[i]
        t(\`typed.\${typed}\`)
        t(\`inferred.\${inferred}\`)
      }
      t(\`first.\${colors[0]}\`)
    `)).toEqual(['first.BLUE', 'inferred.BLUE', 'inferred.YELLOW', 'typed.BLUE', 'typed.YELLOW'])
  })

  it('reads only the function\'s own returns, not those of an object method, getter or class in it', async () => {
    expect(await keysOf(`
      function kind () {
        const o = { m () { return 'a' }, get g () { return 'c' } }
        class C { m () { return 'd' } }
        return 'b'
      }
      t(\`k.\${kind()}\`)
    `)).toEqual(['k.b'])
  })
})

describe('extractor: object types built with utility types (#330)', () => {
  beforeEach(() => {
    vol.reset()
  })

  it('resolves the members of Omit, Pick, Partial, Required, Readonly and NonNullable', async () => {
    expect(await keysOf(`
      type Foo = { type: string; status: 'A' | 'B'; kind: 'x' | 'y'; nested?: { level: 'lo' | 'hi' } }
      type Bar = Omit<Foo, 'type'>
      declare function getBar(): Bar
      const bar: Bar = getBar()
      t(\`barStatus.\${bar.status}\`)
      t(\`level.\${bar.nested?.level}\`)
      const kindOf = (v: Pick<Foo, 'kind'>) => t(\`kind.\${v.kind}\`)
      const statusOf = ({ status }: Partial<Readonly<Required<Foo>>>) => t(\`partial.\${status}\`)
      declare const nested: NonNullable<Foo['nested']>
      t(\`nonNullable.\${nested.level}\`)
      declare const raw: string
      t(\`indexed.\${raw as Bar['status']}\`)
    `)).toEqual([
      'barStatus.A', 'barStatus.B',
      'indexed.A', 'indexed.B',
      'kind.x', 'kind.y',
      'level.hi', 'level.lo',
      'nonNullable.hi', 'nonNullable.lo',
      'partial.A', 'partial.B',
    ])
  })

  it('drops the members Omit removes and Pick leaves out', async () => {
    expect(await keysOf(`
      type Foo = { type: string; status: 'A' | 'B'; kind: 'x' | 'y' }
      declare const omitted: Omit<Foo, 'status' | 'type'> & { status: 'C' }
      t(\`omitted.\${omitted.status}\`)
      declare const picked: Pick<Foo, 'kind'> & { status: 'D' }
      t(\`picked.\${picked.status}\`)
      t(\`pickedKind.\${picked.kind}\`)
    `)).toEqual(['omitted.C', 'picked.D', 'pickedKind.x', 'pickedKind.y'])
  })

  // Each form binds `bar` (or `status`) like `props.bar` (or `props.bar.status`)
  it.each([
    ['a declaration', 'props: Props', 'const { bar } = props; if (bar.status == null) return null; return t("k." + bar.status)'],
    ['a renamed declaration', 'props: Props', 'const { bar: b } = props; return t("k." + b.status)'],
    ['a nested declaration', 'props: Props', 'const { bar: { status } } = props; return t("k." + status)'],
    ['an array member of a declaration', 'props: Props', 'const { items } = props; return items.map(({ status }) => t("k." + status))'],
    ['a nested parameter', '{ bar: { status } }: Props', 'return t("k." + status)'],
    ['a callback parameter', 'props: Props', 'return props.items.map(({ bar }) => t("k." + bar.status))'],
    ['a nested callback parameter', 'props: Props', 'return props.items.map(({ bar: { status } }) => t("k." + status))'],
    ['a for-of variable', 'props: Props', 'for (const { bar } of props.items) t("k." + bar.status)'],
  ])('resolves an object member destructured in %s', async (_, params, body) => {
    expect(await keysOf(`
      type Foo = { type: string; status?: 'A' | 'B' }
      type Bar = Omit<Foo, 'type'> & { type: 'BAR' }
      type Props = { bar: Bar; items: Array<Bar & { bar: Bar }> }
      export function f (${params}) { ${body} }
    `)).toEqual(['k.A', 'k.B'])
  })
})
