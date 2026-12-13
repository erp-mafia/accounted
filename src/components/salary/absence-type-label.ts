'use client'

import { useTranslations } from 'next-intl'

/**
 * The payroll calendar's own label for an absence type (salary_calendar
 * namespace), for the lists that show reported absence: the employee's page
 * and Frånvaro att godkänna. An unknown type shows as itself.
 */
export function useAbsenceTypeLabel(): (type: string) => string {
  const tTypes = useTranslations('salary_calendar')
  return (type: string) => {
    switch (type) {
      case 'sick':
        return tTypes('type_sick')
      case 'vacation':
        return tTypes('type_vacation')
      case 'vab':
        return tTypes('type_vab')
      case 'parental':
        return tTypes('type_parental')
      case 'pregnancy':
        return tTypes('type_pregnancy')
      case 'care_relative':
        return tTypes('type_care_relative')
      case 'study':
        return tTypes('type_study')
      case 'unpaid_leave':
        return tTypes('type_unpaid_leave')
      case 'other_leave':
        return tTypes('type_other_leave')
      default:
        return type
    }
  }
}
