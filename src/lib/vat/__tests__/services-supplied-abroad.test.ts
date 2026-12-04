/**
 * When a customer's services are supplied abroad under ML 2023:200 6 kap.
 * 58-59 §§: a private person (not a beskattningsbar person), living outside
 * the EU as 2 kap. 21-22 §§ draw it, and the card states it.
 */
import { describe, expect, it } from 'vitest'
import {
  SERVICES_SUPPLIED_ABROAD_NOT_ALLOWED_MESSAGES,
  canHoldServicesSuppliedAbroad,
  livesOutsideEu,
  servicesSuppliedAbroadApply,
} from '../services-supplied-abroad'
import { getErrorEntry } from '@/lib/errors/structured-errors'

describe('livesOutsideEu (ML 2 kap. 21-22 §§)', () => {
  it('is true for a country outside the EU, by code or by name', () => {
    for (const country of ['US', 'us', 'GB', 'UK', 'NO', 'CH', 'CA', 'AU', 'Norway', 'USA']) {
      expect(livesOutsideEu(country), country).toBe(true)
    }
  })

  it('is true for a third territory with a code of its own (22 §)', () => {
    // Åland, Jersey, Guernsey, Réunion, Guadeloupe.
    for (const country of ['AX', 'JE', 'GG', 'RE', 'GP']) expect(livesOutsideEu(country), country).toBe(true)
  })

  it('is false for Sweden and the other members', () => {
    for (const country of ['SE', 'DE', 'FI', 'FR', 'IE', 'GR', 'EL', 'Sverige', 'Germany']) {
      expect(livesOutsideEu(country), country).toBe(false)
    }
  })

  it('is false for Monaco and the Isle of Man, which 21 § equates with the EU', () => {
    expect(livesOutsideEu('MC')).toBe(false)
    expect(livesOutsideEu('IM')).toBe(false)
  })

  it('is false when the country is unknown, so the rule falls back to Swedish VAT', () => {
    for (const country of [null, undefined, '', 'ZZ', 'Atlantis', 'Deutschland (Bayern)']) {
      expect(livesOutsideEu(country), String(country)).toBe(false)
    }
  })
})

describe('canHoldServicesSuppliedAbroad', () => {
  it('holds only for an individual living outside the EU', () => {
    expect(canHoldServicesSuppliedAbroad('individual', 'US')).toBe(true)
    expect(canHoldServicesSuppliedAbroad('individual', 'SE')).toBe(false)
    expect(canHoldServicesSuppliedAbroad('individual', 'DE')).toBe(false)
    for (const type of ['swedish_business', 'eu_business', 'non_eu_business', null, undefined]) {
      expect(canHoldServicesSuppliedAbroad(type, 'US'), String(type)).toBe(false)
    }
  })
})

describe('servicesSuppliedAbroadApply', () => {
  it('applies when the card states it and can hold it', () => {
    expect(servicesSuppliedAbroadApply('individual', 'US', true)).toBe(true)
  })

  it('does not apply when the card does not state it', () => {
    expect(servicesSuppliedAbroadApply('individual', 'US', false)).toBe(false)
    expect(servicesSuppliedAbroadApply('individual', 'US', null)).toBe(false)
    expect(servicesSuppliedAbroadApply('individual', 'US', undefined)).toBe(false)
  })

  it('does not apply on a card that states it but cannot hold it', () => {
    expect(servicesSuppliedAbroadApply('individual', 'DE', true)).toBe(false)
    expect(servicesSuppliedAbroadApply('individual', 'IM', true)).toBe(false)
    expect(servicesSuppliedAbroadApply('non_eu_business', 'US', true)).toBe(false)
  })
})

describe('the refusal', () => {
  it('says the same as the error registry', () => {
    const entry = getErrorEntry('CUSTOMER_SERVICES_ABROAD_NOT_ALLOWED')
    expect(entry?.httpStatus).toBe(400)
    expect(entry?.message_sv).toBe(SERVICES_SUPPLIED_ABROAD_NOT_ALLOWED_MESSAGES.sv)
    expect(entry?.message_en).toBe(SERVICES_SUPPLIED_ABROAD_NOT_ALLOWED_MESSAGES.en)
  })
})
