import { describe, expect, it } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import { POPULAR_BANKS } from '@/lib/cash-accounts/popular-banks'
import { BankTiles } from '../BankTiles'

function render(props: Partial<ComponentProps<typeof BankTiles>> = {}): string {
  return renderToString(createElement(BankTiles, { label: 'Välj bank', bankLabel: (bank) => `Koppla ${bank.name}`, otherLabel: 'Annan bank', ...props }))
}

describe('BankTiles', () => {
  it('offers each popular bank and Annan bank as a button where a choice acts in place', () => {
    const html = render({ onPick: () => {} })
    expect(html.match(/<button/g)?.length).toBe(POPULAR_BANKS.length + 1)
    expect(html).not.toContain('disabled=""')
    expect(html).not.toContain('<a ')
  })

  it('links each tile to where a bank is connected otherwise', () => {
    const html = render({ href: '/settings/banking' })
    expect(html.match(/href="\/settings\/banking"/g)?.length).toBe(POPULAR_BANKS.length + 1)
    expect(html).not.toContain('<button')
  })

  it('turns the chosen tile alone while its choice is on its way, and dims the others', () => {
    const html = render({ onPick: () => {}, busy: 'HANDSESS' })
    const tiles = [...html.matchAll(/<button[^>]*>/g)].map(([tag]) => tag)
    const busy = tiles.filter((tag) => tag.includes('aria-busy="true"'))
    expect(busy).toHaveLength(1)
    expect(busy[0]).toContain('aria-label="Koppla Handelsbanken"')
    expect(busy[0]).not.toContain('opacity-40')
    expect(tiles.every((tag) => tag.includes('disabled=""'))).toBe(true)
    expect(tiles.filter((tag) => tag.includes('opacity-40'))).toHaveLength(POPULAR_BANKS.length)
  })
})
