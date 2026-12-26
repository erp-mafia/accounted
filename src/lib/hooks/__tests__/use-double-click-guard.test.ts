import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { isSecondClick } from '../use-double-click-guard'

describe('isSecondClick', () => {
  it('is true until half a second after the question is on screen', () => {
    expect(isSecondClick(1120, 1000)).toBe(true)
    expect(isSecondClick(1499, 1000)).toBe(true)
    expect(isSecondClick(1500, 1000)).toBe(false)
  })

  it('is true for a click made before a slow render drew the question', () => {
    expect(isSecondClick(990, 1000)).toBe(true)
  })
})

/**
 * Neither act is rendered in tests, so this guards the wiring in the source:
 * the element every question of an act is drawn in carries the guard, and the
 * guard is told which question that is.
 */
describe('both onboarding acts', () => {
  const read = (file: string) => readFileSync(path.resolve(__dirname, '../../../components/onboarding', file), 'utf8')

  it('the company questions, and the duplicate stop in the place of one', () => {
    const source = read('journey/OnboardingJourney.tsx')
    expect(source).toContain("const dropSecondClick = useDoubleClickGuard(duplicate ? 'duplicate' : state.step)")
    expect(source).toMatch(/<div className="jny-qarea" key=\{state\.step\} onClickCapture=\{dropSecondClick\}>\s*\{navigation\.ready \? renderStep\(\) : null\}/)
  })

  it('the books steps', () => {
    const source = read('books/BooksJourney.tsx')
    expect(source).toContain('const dropSecondClick = useDoubleClickGuard(state.step)')
    expect(source).toMatch(/<div className="bks-qarea"[^>]* onClickCapture=\{dropSecondClick\}>\s*\{navigation\.ready \? renderStep\(\) : null\}/)
  })
})
