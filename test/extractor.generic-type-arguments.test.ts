import { vol } from 'memfs'
import { vi, describe, it, expect, beforeEach } from 'vitest'
import { glob } from 'glob'
import { findKeys } from '../src/index'

vi.mock('fs/promises', async () => {
  const memfs = await vi.importActual<typeof import('memfs')>('memfs')
  return memfs.fs.promises
})

vi.mock('glob', () => ({ glob: vi.fn() }))

// The files are scanned in the order given
const keysIn = async (files: Record<string, string>) => {
  vol.fromJSON(files)
  vi.mocked(glob).mockResolvedValue(Object.keys(files))
  const { allKeys } = await findKeys({
    locales: ['en'],
    extract: { input: ['src/**/*.ts'], output: 'locales/{{language}}/{{namespace}}.json', functions: ['t'] },
  })
  return [...allKeys.values()].map(k => k.key).sort()
}

const keysOf = (code: string) => keysIn({ '/src/app.ts': code })

const FOO = `
  type Foo = { bar: 'A' | 'B' | 'C' };
`

const EXTENDED = `
  ${FOO}
  type ExtendedObject<T> = T & { addedProperty: boolean };
  declare const foo: Foo;
  declare function addProperty<T> (value: T): ExtendedObject<T>;
`

describe('extractor: generic types used with type arguments (#377)', () => {
  beforeEach(() => {
    vol.reset()
  })

  it('resolves a generic type alias that is not an object literal with its arguments', async () => {
    expect(await keysOf(`${EXTENDED}
      const extendedFoo: ExtendedObject<Foo> = addProperty(foo);
      const bar = extendedFoo.bar;
      t(\`a.\${bar}\`);
      const bar2: ExtendedObject<Foo>['bar'] = addProperty(foo).bar;
      t(\`b.\${bar2}\`);
    `)).toEqual(['a.A', 'a.B', 'a.C', 'b.A', 'b.B', 'b.C'])
  })

  it('gives the members of an object type passed as an argument', async () => {
    expect(await keysOf(`${FOO}
      interface Box<T> { value: T }
      type Wrap<T> = { inner: T };
      declare const box: Box<Foo>;
      declare const wrap: Wrap<Box<Foo>>;
      t(\`a.\${box.value.bar}\`);
      t(\`b.\${wrap.inner.value.bar}\`);
    `)).toEqual(['a.A', 'a.B', 'a.C', 'b.A', 'b.B', 'b.C'])
  })

  it('reads the values of a generic interface through an intersection alias, as in formik', async () => {
    expect(await keysOf(`
      type Foo = { foo: 'A' | 'B' };
      interface FormikState<Values> { values: Values; touched: boolean }
      interface FormikHandlers { handleReset: () => void }
      type FormikProps<Values> = FormikHandlers & FormikState<Values> & { dirty: boolean };
      const render = (props: FormikProps<Foo>) => t(\`FOO.\${props.values.foo}\`);
    `)).toEqual(['FOO.A', 'FOO.B'])
  })

  it('resolves an alias used with an argument to that argument, not to its constraint', async () => {
    expect(await keysOf(`
      type Kind = 'a' | 'b' | 'c';
      type WithNone<T extends string> = T | 'none';
      type Only<T extends Kind> = T;
      declare const x: WithNone<'a' | 'b'>;
      declare const y: Only<'c'>;
      t(\`x.\${x}\`);
      t(\`y.\${y}\`);
    `)).toEqual(['x.a', 'x.b', 'x.none', 'y.c'])
  })

  it('falls back to the constraint for an argument it cannot read', async () => {
    expect(await keysOf(`
      type Kind = 'a' | 'b';
      type WithNone<T extends Kind> = T | 'none';
      interface Common { level: 'l1' | 'l2' }
      type Tagged<T extends Kind> = { tag: T } & Common;
      type Ext<T extends Common> = T & { added: boolean };
      function f<K extends Kind> (k: WithNone<K>, v: Tagged<K>) {
        t(\`x.\${k}\`);
        t(\`tag.\${v.tag}\`);
      }
      declare const p: WithNone<FromAnUnscannedPackage>;
      declare const q: Ext<AlsoUnscanned>;
      t(\`p.\${p}\`);
      t(\`q.\${q.level}\`);
    `)).toEqual(['p.a', 'p.b', 'p.none', 'q.l1', 'q.l2', 'tag.a', 'tag.b', 'x.a', 'x.b', 'x.none'])
  })

  it('reads a default in the file declaring it, with the parameters before it', async () => {
    expect(await keysIn({
      '/src/types.ts': `
        type Foo = { bar: 'X' };
        export type Ext<T, U = Foo> = T & { u: U };
        export type Pair<T, U = T> = T & { second: U };
      `,
      '/src/app.ts': `
        import type { Ext, Pair } from './types';
        type Foo = { bar: 'A' | 'B' };
        type Baz = { baz: 'Z' };
        declare const v: Ext<Baz>;
        declare const p: Pair<Foo>;
        t(\`u.\${v.u.bar}\`);
        t(\`s.\${p.second.bar}\`);
      `,
    })).toEqual(['s.A', 's.B', 'u.X'])
  })

  it('resolves an instantiated alias wherever a type is written', async () => {
    expect(await keysOf(`${EXTENDED}
      type Id<T> = T;
      type Maybe<T> = T | null | undefined;
      const getFoo = (): ExtendedObject<Foo> => addProperty(foo);
      declare const raw: unknown;
      declare const id: Id<Foo>;
      declare const maybe: Maybe<ExtendedObject<Foo>>;
      t(\`a.\${(raw as ExtendedObject<Foo>).bar}\`);
      t(\`b.\${getFoo().bar}\`);
      const c = (p: ExtendedObject<Foo>) => t(\`c.\${p.bar}\`);
      t(\`d.\${id.bar}\`);
      t(\`e.\${maybe.bar}\`);
    `)).toEqual([
      'a.A', 'a.B', 'a.C', 'b.A', 'b.B', 'b.C', 'c.A', 'c.B', 'c.C', 'd.A', 'd.B', 'd.C', 'e.A', 'e.B', 'e.C',
    ])
  })

  it('resolves an argument in the file that passes it, not in the file declaring the alias', async () => {
    expect(await keysIn({
      '/src/types.ts': `
        type Foo = { bar: 'X' };
        export type ExtendedObject<T> = T & { addedProperty: boolean; own: Foo };
      `,
      '/src/app.ts': `
        import type { ExtendedObject } from './types';
        type Foo = { bar: 'A' | 'B' };
        declare const value: ExtendedObject<Foo>;
        t(\`a.\${value.bar}\`);
        t(\`b.\${value.own.bar}\`);
      `,
    })).toEqual(['a.A', 'a.B', 'b.X'])
  })

  it('resolves an alias imported under another name, through a namespace, or declared in a later file', async () => {
    expect(await keysIn({
      '/src/app.ts': `
        import type { ExtendedObject as Ext } from './types';
        import type * as Types from './types';
        type Foo = { bar: 'A' | 'B' };
        declare const a: Ext<Foo>;
        declare const b: Types.ExtendedObject<Foo>;
        t(\`a.\${a.bar}\`);
        t(\`b.\${b.bar}\`);
      `,
      '/src/types.ts': `
        export type ExtendedObject<T> = T & { addedProperty: boolean };
      `,
    })).toEqual(['a.A', 'a.B', 'b.A', 'b.B'])
  })

  it('stops at a recursive alias', async () => {
    expect(await keysOf(`
      type Foo = { bar: 'A' | 'B' };
      type Rec<T> = T | Rec<T>;
      type Many<T> = T | Many<T> | Many<T> | Many<T> | Many<T>;
      type Chain<T> = T & { next: Chain<T> };
      type Tree<T> = T & { left: Tree<T>; right: Tree<T> } | Tree<T>;
      declare const r: Rec<'x' | 'y'>;
      declare const m: Many<'m'>;
      declare const c: Chain<Foo>;
      declare const tree: Tree<Foo>;
      t(\`r.\${r}\`);
      t(\`m.\${m}\`);
      t(\`c.\${c.bar}\`);
      t(\`n.\${c.next.next.bar}\`);
      t(\`t.\${tree.left.right.bar}\`);
    `)).toEqual(['c.A', 'c.B', 'm.m', 'n.A', 'n.B', 'r.x', 'r.y', 't.A', 't.B'])
  })
})
