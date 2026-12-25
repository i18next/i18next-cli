import { describe, it, expect } from 'vitest'
import { minimatch } from 'minimatch'
import { toGlobPatterns } from '../src/utils/file-utils'

describe('toGlobPatterns', () => {
  it.each([
    [String.raw`C:\Users\RUNNER~1\src\a.tsx`, 'C:/Users/RUNNER~1/src/a.tsx'],
    [String.raw`c:\app\src\**\*.tsx`, 'c:/app/src/**/*.tsx'],
    [String.raw`\\server\share\src\a.tsx`, '//server/share/src/a.tsx']
  ])('writes the absolute Windows path %s with forward slashes', (pattern, expected) => {
    expect(toGlobPatterns(pattern)).toEqual([expected])
  })

  it('gives patterns that match the file on Windows', () => {
    const file = String.raw`C:\app\src\a.tsx`
    for (const pattern of toGlobPatterns([file, String.raw`C:\app\src\*.tsx`])) {
      expect(minimatch(file, pattern, { platform: 'win32' })).toBe(true)
    }
  })

  it('leaves relative patterns and escaped characters alone', () => {
    const patterns = ['src/**/*.tsx', String.raw`app/\[id\]/*.tsx`, String.raw`\[id\]/*.tsx`, '/app/src/a.tsx']
    expect(toGlobPatterns(patterns)).toEqual(patterns)
  })
})
