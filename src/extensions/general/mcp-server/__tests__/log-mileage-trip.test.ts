/**
 * gnubok_log_mileage_trip: a trip in a company car (förmånsbil) must name the
 * vehicle, and the listed schema says so where the agent reads it, so an agent
 * that follows the schema is not refused on its first call.
 */
import { describe, it, expect, vi } from 'vitest'

import { tools } from '../server'

const logTrip = tools.find((t) => t.name === 'gnubok_log_mileage_trip')!
const trip = { trip_date: '2026-11-03', distance_km: 42, from_location: 'Uppsala', to_location: 'Stockholm', purpose: 'Kundmöte' }

describe('gnubok_log_mileage_trip: vehicle_registration', () => {
  it('says in its schema that a company car needs vehicle_registration, as the refusal applies it', async () => {
    const properties = (logTrip.inputSchema as { properties: Record<string, { description?: string }> }).properties
    expect(properties.vehicle_registration.description).toMatch(/Required unless vehicle_type is own_car \(the default\)/)

    const from = vi.fn()
    for (const vehicle_type of ['company_car_fossil', 'company_car_electric']) {
      await expect(
        logTrip.execute({ ...trip, vehicle_type }, 'company-1', 'user-1', { from } as never),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', issues: [{ field: 'vehicle_registration' }] })
    }
    expect(from).not.toHaveBeenCalled()
  })
})
