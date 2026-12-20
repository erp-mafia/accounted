import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { Select } from '../select'

/** The handler Radix is given: the root sits inside the label's provider. */
function radixHandler(onValueChange: (value: string) => void) {
  const provider = Select({ value: '25', onValueChange, children: null }) as ReactElement<{
    children: ReactElement<{ onValueChange: (value: string) => void }>
  }>
  return provider.props.children.props.onValueChange
}

describe('Select', () => {
  it("passes a pick on and not the empty value Radix reports while the items change, which a VAT rate read as 0", () => {
    const onValueChange = vi.fn()
    const report = radixHandler(onValueChange)
    report('')
    expect(onValueChange).not.toHaveBeenCalled()
    report('0')
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith('0')
  })
})
