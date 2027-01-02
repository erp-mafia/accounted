/**
 * The app's stylesheet compiles without a complaint.
 *
 * Tailwind reads class names out of every file of the repo, comments and help
 * texts included, so a made-up one, such as a value with a star in it, becomes
 * a rule no browser can parse. The production build drops it with a warning
 * nobody reads; the development server refuses the whole stylesheet.
 */
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import tailwind from '@tailwindcss/postcss'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => vi.restoreAllMocks())

it('compiles src/app/globals.css as the build does, with no warning', async () => {
  const said: string[] = []
  for (const level of ['warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => void said.push(args.join(' ')))
  // postcss is Tailwind's own dependency: the one it was built against.
  const postcss = createRequire(createRequire(import.meta.url).resolve('@tailwindcss/postcss'))('postcss')
  const from = path.join(process.cwd(), 'src/app/globals.css')
  const result = await postcss([tailwind({ optimize: { minify: false } })]).process(fs.readFileSync(from, 'utf8'), { from })
  expect(result.css.length).toBeGreaterThan(100_000)
  expect([...result.warnings().map(String), ...said], 'a file of the repo holds something Tailwind reads as a class name; the line under "Unexpected token" shows it').toEqual([])
})
