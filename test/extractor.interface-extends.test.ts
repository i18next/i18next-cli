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

const ANIMAL = `
  type Animal = { type: 'DUCK' } | { type: 'DOG' };
`

describe('extractor: members an interface inherits through extends (#380)', () => {
  beforeEach(() => {
    vol.reset()
  })

  it('reads the members of a generic base with the type arguments of the interface', async () => {
    expect(await keysOf(`${ANIMAL}
      interface CoreRow<TData> { id: string; original: TData }
      interface Row<TData> extends CoreRow<TData> { depth: number }
      declare const row: Row<Animal>;
      t(\`a.\${row.original.type}\`);
    `)).toEqual(['a.DOG', 'a.DUCK'])
  })

  it('reads several bases, a non-generic one, and keeps an own member over an inherited one', async () => {
    expect(await keysOf(`
      interface Sized { size: 's' | 'm' }
      interface Kinded { kind: 'a' | 'b' }
      interface Props extends Sized, Kinded { kind: 'a'; own: 'x' }
      declare const p: Props;
      t(\`size.\${p.size}\`);
      t(\`kind.\${p.kind}\`);
      t(\`own.\${p.own}\`);
      const f = ({ size }: Props) => t(\`param.\${size}\`);
    `)).toEqual(['kind.a', 'own.x', 'param.m', 'param.s', 'size.m', 'size.s'])
  })

  it('reads a base that is an object type alias, an Omit or a chain of interfaces', async () => {
    expect(await keysOf(`${ANIMAL}
      type Base<T> = { original: T; hidden: 'h' };
      interface A<T> extends Omit<Base<T>, 'hidden'> { a: 'a' }
      interface B<T> extends A<T> { b: 'b' }
      declare const b: B<Animal>;
      t(\`x.\${b.original.type}\`);
      t(\`y.\${b.a}\`);
    `)).toEqual(['x.DOG', 'x.DUCK', 'y.a'])
  })

  it('types a callback parameter through extends, as material-react-table does with TanStack Table', async () => {
    expect(await keysOf(`${ANIMAL}
      interface CoreRow<TData> { original: TData }
      interface VisibilityRow<TData> { getIsVisible: () => boolean }
      interface Row<TData> extends CoreRow<TData>, VisibilityRow<TData> { depth: number }
      type MRT_Row<TData> = Omit<Row<TData>, 'getAllCells'> & { getAllCells: () => unknown[] };
      interface MRT_ColumnDef<TData> {
        accessorFn?: (originalRow: TData) => unknown;
        Cell?: (props: { row: MRT_Row<TData> }) => string;
      }
      const col: MRT_ColumnDef<Animal> = {
        Cell: ({ row }) => t(\`cell.\${row.original.type}\`),
      };
    `)).toEqual(['cell.DOG', 'cell.DUCK'])
  })

  it('reads a base declared in another file, also one scanned later, and through a namespace import', async () => {
    expect(await keysIn({
      '/src/app.ts': `
        import type { CoreRow } from './core';
        import type * as Core from './core';
        type Animal = { type: 'DUCK' } | { type: 'DOG' };
        interface Row<TData> extends CoreRow<TData> { depth: number }
        interface NsRow<TData> extends Core.CoreRow<TData> { depth: number }
        declare const row: Row<Animal>;
        declare const nsRow: NsRow<Animal>;
        t(\`a.\${row.original.type}\`);
        t(\`b.\${nsRow.original.type}\`);
        t(\`c.\${row.status}\`);
      `,
      '/src/core.ts': `
        type Status = 'on' | 'off';
        export interface CoreRow<TData> { original: TData; status: Status }
      `,
    })).toEqual(['a.DOG', 'a.DUCK', 'b.DOG', 'b.DUCK', 'c.off', 'c.on'])
  })

  it('reads a generic interface used without arguments with its defaults', async () => {
    expect(await keysOf(`${ANIMAL}
      interface CoreRow<TData> { original: TData }
      interface Row<TData = Animal> extends CoreRow<TData> { depth: number }
      interface BaseProps<T> { size: T }
      interface TableProps<T = 's' | 'm'> extends BaseProps<T> { dense: boolean }
      declare const r: Row;
      t(\`bare.\${r.original.type}\`);
      function F ({ size }: TableProps) { return t(\`size.\${size}\`) }
    `)).toEqual(['bare.DOG', 'bare.DUCK', 'size.m', 'size.s'])
  })

  it('reads a base imported under another name, and not the bases of a same-named interface for an object type', async () => {
    expect(await keysIn({
      '/src/a.ts': `
        type L = 'L1' | 'L2';
        interface Base<T> { leak: L }
        export interface Foo<T> extends Base<T> { x: T }
        export interface CoreRow<TData> { original: TData }
      `,
      '/src/b.ts': `
        export type Foo<T> = { x: T };
      `,
      // \`Foo\` not imported: the bare name means the declaration read last, the object type of b.ts
      '/src/c.ts': `
        import type { CoreRow as CR } from './a';
        type Animal = { type: 'DUCK' } | { type: 'DOG' };
        interface Row<TData> extends CR<TData> { depth: number }
        declare const f: Foo<'v'>;
        declare const row: Row<Animal>;
        t(\`x.\${f.x}\`);
        t(\`leak.\${(f as any).leak}\`);
        t(\`r.\${row.original.type}\`);
      `,
    })).toEqual(['r.DOG', 'r.DUCK', 'x.v'])
  })

  it('stops at interfaces that extend each other', async () => {
    expect(await keysOf(`
      interface A extends B { a: 'x' }
      interface B extends A { b: 'y' }
      interface Node<T> extends Wrap<Node<T>> { value: T }
      interface Wrap<T> { inner: T }
      declare const a: A;
      declare const n: Node<'v'>;
      t(\`a.\${a.a}\`);
      t(\`b.\${a.b}\`);
      t(\`n.\${n.value}\`);
      t(\`i.\${n.inner.inner.value}\`);
    `)).toEqual(['a.x', 'b.y', 'i.v', 'n.v'])
  })
})
