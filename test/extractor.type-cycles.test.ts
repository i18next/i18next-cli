import { vol } from 'memfs'
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { MockInstance } from 'vitest'
import { glob } from 'glob'
import { findKeys } from '../src/index'
import { ExpressionResolver } from '../src/extractor/parsers/expression-resolver'

vi.mock('fs/promises', async () => {
  const memfs = await vi.importActual<typeof import('memfs')>('memfs')
  return memfs.fs.promises
})

vi.mock('glob', () => ({ glob: vi.fn() }))

// A type read again inside itself recursed to the stack limit, and every catch on the way swallowed the
// overflow and went on with the next member, so extract never ended (#387). Past this many reads of a
// type every further read fails at once, so such a test fails instead of hanging.
const BUDGET = 20_000
let reads = 0
let spy: MockInstance | undefined

// The files in `scanned` are read (all of them by default, in the order the extractor sorts them); the others are
// only imported
const keysIn = async (files: Record<string, string>, scanned = Object.keys(files)) => {
  vol.fromJSON(files)
  vi.mocked(glob).mockResolvedValue(scanned)
  const { allKeys } = await findKeys({
    locales: ['en'],
    extract: { input: ['src/**/*.{ts,tsx}'], output: 'locales/{{language}}/{{namespace}}.json', functions: ['t'] },
  })
  return [...allKeys.values()].map(k => k.key).sort()
}

const BASE = `
  export interface BaseProps { id?: string }
  export interface TableProps { variant?: 'simple' | 'striped' }
`

describe('extractor: types that refer to themselves (#387)', () => {
  beforeEach(() => {
    vol.reset()
    reads = 0
    const read = ExpressionResolver.prototype.resolveTypeMembers
    spy = vi.spyOn(ExpressionResolver.prototype, 'resolveTypeMembers').mockImplementation(function (this: ExpressionResolver, type: any) {
      if (++reads > BUDGET) throw new Error('runaway')
      return read.call(this, type)
    })
  })

  afterEach(() => {
    spy?.mockRestore()
    expect(reads).toBeLessThan(BUDGET)
  })

  it('ends for a generic interface that extends and shares its name with an import from a file it does not scan', async () => {
    expect(await keysIn({
      '/src/base.ts': BASE,
      '/src/table.tsx': `
        import { useTranslation } from 'react-i18next';
        import type { BaseProps, TableProps as LibTableProps } from './base';

        export interface TableProps<T> extends BaseProps {
          data: T[];
          variant?: LibTableProps['variant'];
        }

        export function Table<T>({ data }: TableProps<T>) {
          const { t } = useTranslation();
          return t('table.rows', { count: data.length });
        }
      `,
    }, ['/src/table.tsx'])).toEqual(['table.rows_one', 'table.rows_other'])
  })

  it('reads the imported type, not the importing file\'s own of the same name, also from a package or through a barrel', async () => {
    const table = (from: string) => `
      import type { BaseProps, TableProps as LibTableProps } from '${from}';
      export interface TableProps<T> extends BaseProps { data: T[]; variant?: LibTableProps['variant'] }
      declare const p: TableProps<string>;
      t(\`v.\${p.variant}\`);
    `
    // the package's declaration file is scanned before the file wrapping it, as the extractor sorts them
    expect(await keysIn({
      '/node_modules/@lib/table/index.d.ts': BASE,
      '/src/table.ts': table('@lib/table'),
    })).toEqual(['v.simple', 'v.striped'])
    vol.reset()
    expect(await keysIn({ '/src/base.ts': BASE, '/src/table.ts': table('./base') })).toEqual(['v.simple', 'v.striped'])
    vol.reset()
    expect(await keysIn({
      '/src/base.ts': BASE,
      '/src/index.ts': "export * from './base';",
      '/src/table.ts': table('./index'),
    }, ['/src/index.ts', '/src/table.ts'])).toEqual([])
  })

  it('never reads an interface, a type or an enum imported under another name as the importing file\'s own', async () => {
    expect(await keysIn({
      '/src/lib.ts': `
        export interface TableProps { other?: 'o' }
        export type Size = 'lib';
        export enum Status { L = 'lib' }
      `,
      '/src/app.ts': `
        import type { TableProps as LibTableProps, Size as LibSize } from './lib';
        import { Status as LibStatus } from './lib';
        interface TableProps { size: 'own1' | 'own2' }
        type Size = 'own';
        enum Status { A = 'own' }
        declare const p: LibTableProps;
        declare const z: LibSize;
        declare const s: LibStatus;
        declare const own: TableProps;
        t(\`iface.\${p.size}\`);
        t(\`alias.\${z}\`);
        t(\`enum.\${s}\`);
        t(\`own.\${own.size}\`);
      `,
    }, ['/src/app.ts'])).toEqual(['own.own1', 'own.own2'])
  })

  it('never reads another wrapper of the imported type, whatever alias it imports it under', async () => {
    // both files wrap the package's TableProps under their own name; b.tsx's `size` comes from the package,
    // which is not scanned, so it gives no keys, never a.tsx's own `size`
    expect(await keysIn({
      '/src/a.tsx': `
        import type { TableProps as BaseTableProps } from '@lib/table';
        export interface TableProps<T> extends BaseTableProps { size?: 'a1' | 'a2' }
      `,
      '/src/b.tsx': `
        import type { TableProps as LibTableProps } from '@lib/table';
        export interface TableProps<T> extends LibTableProps { data: T[] }
        declare const b: TableProps<string>;
        t(\`bs.\${b.size}\`);
      `,
    })).toEqual([])
  })

  it('ends for a namespace import of a file it does not scan and a generic object type read through an alias', async () => {
    expect(await keysIn({
      '/src/base.ts': BASE,
      '/src/table.ts': `
        import type * as Lib from './base';
        import type { Props as LibProps } from './base';
        export interface TableProps<T> extends Lib.BaseProps { data: T[]; variant?: Lib.TableProps['variant'] }
        export type Props<T> = { data: T[]; v: LibProps<T>['v'] };
        declare const p: TableProps<string>;
        declare const q: Props<string>;
        t(\`v.\${p.variant}\`);
        t(\`q.\${q.v}\`);
      `,
    }, ['/src/table.ts'])).toEqual([])
  })

  it('reads a generic interface indexing itself or another one that indexes it back', async () => {
    expect(await keysIn({
      '/src/app.ts': `
        interface Props<T> { data: T[]; size: 's' | 'm'; iconSize?: Props<T>['size'] }
        interface A<T> { a: 'a1' | 'a2'; x?: B<T>['y']; t?: T }
        interface B<T> { y: 'y1' | 'y2'; z?: A<T>['a']; t?: T }
        declare const p: Props<string>;
        declare const a: A<string>;
        declare const b: B<string>;
        t(\`icon.\${p.iconSize}\`);
        t(\`x.\${a.x}\`);
        t(\`z.\${b.z}\`);
      `,
    })).toEqual(['icon.m', 'icon.s', 'x.y1', 'x.y2', 'z.a1', 'z.a2'])
  })
})
