import fs from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'

/**
 * A page loads only the icons it renders (scripts/perf/README.md, "Page
 * budgets"). Turbopack leaves an unused icon out only when a function
 * declaration is all that reads its import; an icon made by a constant put
 * all of them in the first load of every page.
 */
it('reads each icon of the package in a function declaration of its own', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../index.tsx'), 'utf8')
  const imported = [...source.matchAll(/^import \{ (\w+) as (\w+) \} from '@heroicons-animated\/react\//gm)]
  expect(imported.length).toBe(source.match(/@heroicons-animated\/react\//g)?.length)
  for (const [, icon, glyph] of imported) {
    expect(source).toContain(`\nexport function ${icon}(props: IconProps) { return <AnimatedIcon source={${glyph}} {...props} /> }\n`)
    expect(source.match(new RegExp(`\\b${glyph}\\b`, 'g')), glyph).toHaveLength(2)
  }
})
