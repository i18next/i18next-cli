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
  return [...allKeys.values()].map(k => `${k.ns}:${k.key}`).sort()
}

const ANIMAL = `
  import { TFunction } from "i18next";
  type AnimalType = "DUCK" | "DOG";
  type AnimalBase<T extends AnimalType> = { type: T };
  type Duck = AnimalBase<"DUCK"> & { fly: true; swim: true };
  type Dog = AnimalBase<"DOG"> & { swim: true };
  type Animal = Duck | Dog;
  type MRT_RowData = Record<string, any>;
  interface MRT_ColumnDef<TData extends MRT_RowData, TValue = unknown> {
    accessorFn?: (originalRow: TData) => TValue;
  }
`

describe('extractor: callback parameters typed by an annotated object literal (#376)', () => {
  beforeEach(() => {
    vol.reset()
  })

  it('types the callback of an object annotated with a generic interface', async () => {
    expect(await keysOf(`${ANIMAL}
      export const getAnimalColumn = (t: TFunction<"common">) => {
        const animalCol: MRT_ColumnDef<Animal> = {
          accessorFn: (row) => t(\`table.animalType.\${row.type}\`),
        };
        return animalCol;
      };
    `)).toEqual(['common:table.animalType.DOG', 'common:table.animalType.DUCK'])
  })

  it('types it under satisfies, as and a type assertion, and in arrays', async () => {
    expect(await keysOf(`${ANIMAL}
      const a = { accessorFn: (row) => t(\`a.\${row.type}\`) } satisfies MRT_ColumnDef<Animal>;
      const b = { accessorFn: (row) => t(\`b.\${row.type}\`) } as MRT_ColumnDef<Animal>;
      const e = <MRT_ColumnDef<Animal>>{ accessorFn: (row) => t(\`e.\${row.type}\`) };
      const c: MRT_ColumnDef<Animal>[] = [{ accessorFn: (row) => t(\`c.\${row.type}\`) }];
      const d = [{ accessorFn: (row) => t(\`d.\${row.type}\`) }] satisfies ReadonlyArray<MRT_ColumnDef<Animal>>;
    `)).toEqual([
      'translation:a.DOG', 'translation:a.DUCK',
      'translation:b.DOG', 'translation:b.DUCK',
      'translation:c.DOG', 'translation:c.DUCK',
      'translation:d.DOG', 'translation:d.DUCK',
      'translation:e.DOG', 'translation:e.DUCK',
    ])
  })

  it('types function expressions, method shorthand and destructured parameters', async () => {
    expect(await keysOf(`${ANIMAL}
      const a: MRT_ColumnDef<Animal> = { accessorFn: function (row) { return t(\`a.\${row.type}\`) } };
      const b: MRT_ColumnDef<Animal> = { accessorFn (row) { return t(\`b.\${row.type}\`) } };
      const c: MRT_ColumnDef<Animal> = { accessorFn: ({ type }) => t(\`c.\${type}\`) };
    `)).toEqual([
      'translation:a.DOG', 'translation:a.DUCK',
      'translation:b.DOG', 'translation:b.DUCK',
      'translation:c.DOG', 'translation:c.DUCK',
    ])
  })

  it('types members of a non-generic interface, method signatures and later parameters', async () => {
    expect(await keysOf(`
      type Status = 'ok' | 'failed';
      type Row = { status: Status };
      interface Column {
        render?: (row: Row) => string;
        format(value: string, status: Status): string;
      }
      const col: Column = {
        render: (row) => t(\`render.\${row.status}\`),
        format: (value, status) => t(\`format.\${status}\`),
      };
    `)).toEqual(['translation:format.failed', 'translation:format.ok', 'translation:render.failed', 'translation:render.ok'])
  })

  it('types members of a generic type alias, with defaults for missing type arguments', async () => {
    expect(await keysOf(`
      type Size = 's' | 'm';
      type Item = { size: Size };
      type Col<T, U = Size> = { render: (row: T, fallback: U) => string };
      const col: Col<Item> = { render: (row, fallback) => t(\`size.\${row.size}\`) + t(\`fallback.\${fallback}\`) };
    `)).toEqual(['translation:fallback.m', 'translation:fallback.s', 'translation:size.m', 'translation:size.s'])
  })

  it('files the keys of a TFunction parameter typed by the interface under its namespace', async () => {
    expect(await keysOf(`
      import { TFunction } from 'i18next';
      interface Column { header: (t: TFunction<'table'>) => string }
      const col: Column = { header: (t) => t('header.name') };
    `)).toEqual(['table:header.name'])
  })

  it('gives a method shorthand its own scope', async () => {
    expect(await keysOf(`
      import { useTranslation } from 'react-i18next';
      export function Comp () {
        const { t } = useTranslation('outer');
        return {
          first () { const { t } = useTranslation('inner'); return t('first') },
          second () { return t('second') },
        };
      }
    `)).toEqual(['inner:first', 'outer:second'])
  })

  it('leaves a parameter with its own annotation as it is', async () => {
    expect(await keysOf(`${ANIMAL}
      type Cat = { type: 'CAT' };
      const col: MRT_ColumnDef<Animal> = { accessorFn: (row: Cat) => t(\`animal.\${row.type}\`) };
    `)).toEqual(['translation:animal.CAT'])
  })
})

describe('extractor: the type argument of useMemo and useState types the value their function returns (#381)', () => {
  beforeEach(() => {
    vol.reset()
  })

  it('types the columns of useMemo<MRT_ColumnDef<Animal>[]>, as the material-react-table docs write them', async () => {
    expect(await keysOf(`${ANIMAL}
      import React, { useMemo } from 'react';
      export const useColumns = (t: TFunction) => {
        const a = useMemo<MRT_ColumnDef<Animal>[]>(() => [{ accessorFn: (row) => t(\`a.\${row.type}\`) }], [t]);
        const b = useMemo<MRT_ColumnDef<Animal>[]>(() => {
          if (!t) return [];
          return [{ accessorFn: (row) => t(\`b.\${row.type}\`) }];
        }, [t]);
        const c = React.useMemo<MRT_ColumnDef<Animal>>(function () { return { accessorFn: (row) => t(\`c.\${row.type}\`) } }, [t]);
        return [a, b, c];
      };
    `)).toEqual([
      'translation:a.DOG', 'translation:a.DUCK', 'translation:b.DOG', 'translation:b.DUCK',
      'translation:c.DOG', 'translation:c.DUCK',
    ])
  })

  it('types the lazy initial state of useState<T>, and not the return of a nested function', async () => {
    expect(await keysOf(`${ANIMAL}
      import { useMemo, useState } from 'react';
      export const useColumns = (t: TFunction) => {
        const [cols] = useState<MRT_ColumnDef<Animal>[]>(() => [{ accessorFn: (row) => t(\`s.\${row.type}\`) }]);
        const other = useMemo<MRT_ColumnDef<Animal>[]>(() => {
          const make = () => { return [{ accessorFn: (row) => t(\`n.\${row.type}\`) }] };
          return make();
        }, [t]);
        return [cols, other];
      };
    `)).toEqual(['translation:s.DOG', 'translation:s.DUCK'])
  })

  it('types a useState<T> value, a parenthesised object and a useMemo assigned to a typed variable', async () => {
    expect(await keysOf(`${ANIMAL}
      import { useMemo, useState } from 'react';
      export const useColumns = (t: TFunction) => {
        const [cols] = useState<MRT_ColumnDef<Animal>[]>([{ accessorFn: (row) => t(\`v.\${row.type}\`) }]);
        const one = useMemo<MRT_ColumnDef<Animal>>(() => ({ accessorFn: (row) => t(\`p.\${row.type}\`) }), [t]);
        const typed: MRT_ColumnDef<Animal>[] = useMemo(() => [{ accessorFn: (row) => t(\`d.\${row.type}\`) }], [t]);
        return [cols, one, typed];
      };
    `)).toEqual([
      'translation:d.DOG', 'translation:d.DUCK', 'translation:p.DOG', 'translation:p.DUCK',
      'translation:v.DOG', 'translation:v.DUCK',
    ])
  })

  it('leaves useCallback<T> alone: its type argument types the function, not what it returns', async () => {
    expect(await keysOf(`${ANIMAL}
      import { useCallback } from 'react';
      export const useMake = (t: TFunction) => useCallback<() => MRT_ColumnDef<Animal>[]>(() => [{ accessorFn: (row) => t(\`c.\${row.type}\`) }], [t]);
    `)).toEqual([])
  })
})
