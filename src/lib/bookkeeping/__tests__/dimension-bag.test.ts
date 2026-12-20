import { expect, it } from 'vitest'
import { isDimensionTag } from '../dimension-bag'
import { DimensionsBagSchema } from '../dimension-resolver'

it.each([
  ['1', 'KS01', true],
  ['6', 'Projekt Ö 1', true],
  ['20', 'x'.repeat(40), true],
  ['20', 'x'.repeat(41), false],
  ['6', '', false],
  ['6', '😀'.repeat(40), true],
  ['6', '😀'.repeat(41), false],
  ['6', ' ', true],
  ['6', 'A"B', false],
  ['6', 'A{B', false],
  ['6', 'A}B', false],
  ['0', 'A', false],
  ['01', 'A', false],
  ['6 ', 'A', false],
  ['6\n', 'A', false],
  ['', 'A', false],
  ['abc', 'A', false],
])('reads %j with %j as the bag schema does', (dimNo, code, valid) => {
  expect(isDimensionTag(dimNo, code)).toBe(valid)
  expect(DimensionsBagSchema.safeParse(JSON.parse(`{${JSON.stringify(dimNo)}:${JSON.stringify(code)}}`)).success).toBe(valid)
})
