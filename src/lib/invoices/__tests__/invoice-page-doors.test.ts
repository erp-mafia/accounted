import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { INVOICE_PAGE_DOORS, invoicePageDoors, type InvoicePageDoor } from '../invoice-page-doors'

const DOORS = Object.entries(INVOICE_PAGE_DOORS) as [InvoicePageDoor, string][]
const page = readFileSync(path.resolve('src/app/(dashboard)/invoices/[id]/page.tsx'), 'utf8')

describe('invoicePageDoors', () => {
  it.each(['owner', 'admin', 'member'])('%s is offered every action', (role) => {
    expect(Object.values(invoicePageDoors(role))).toEqual(DOORS.map(() => true))
  })

  it('Fakturering is offered none that its route refuses', () => {
    expect(Object.values(invoicePageDoors('invoicer'))).toEqual(DOORS.map(() => false))
  })

  it.each(DOORS)('%s names a route that exists: %s', (_door, route) => {
    const [method, url] = route.split(' ')
    const file = path.resolve(`src/app${url}/route.ts`)
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8')).toMatch(new RegExp(`export (const|async function) ${method}\\b`))
  })

  it.each(DOORS)('the invoice page asks for %s', (door) => {
    expect(page).toContain(`doors.${door}`)
  })
})
