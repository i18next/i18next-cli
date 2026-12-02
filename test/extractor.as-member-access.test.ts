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

const ANIMAL = `
  type AnimalType = "DUCK" | "DOG";
  type AnimalBase<T extends AnimalType> = { type: T };
  type Duck = AnimalBase<"DUCK"> & { fly: true; swim: true };
  type Dog = AnimalBase<"DOG"> & { swim: true };
  type Animal = Duck | Dog;
`

describe('extractor: members of an object asserted to a type (#376)', () => {
  beforeEach(() => {
    vol.reset()
  })

  it('resolves a member read through as, satisfies or a type assertion', async () => {
    expect(await keysOf(`${ANIMAL}
      const a = (row: any) => t(\`a.\${(row as Animal).type}\`);
      const b = (row: any) => t(\`b.\${(row satisfies Animal).type}\`);
      const c = (row: any) => t(\`c.\${(<Animal>row)['type']}\`);
    `)).toEqual(['a.DOG', 'a.DUCK', 'b.DOG', 'b.DUCK', 'c.DOG', 'c.DUCK'])
  })

  it('types a variable or a destructuring initialised by an assertion', async () => {
    expect(await keysOf(`${ANIMAL}
      declare const raw: unknown;
      const animal = raw as Animal;
      t(\`a.\${animal.type}\`);
      const { type } = raw as Animal;
      t(\`b.\${type}\`);
    `)).toEqual(['a.DOG', 'a.DUCK', 'b.DOG', 'b.DUCK'])
  })
})
