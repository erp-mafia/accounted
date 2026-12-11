// AUTO-GENERATED: do not edit. Run `npm run setup:extensions` to regenerate.
// What the enabled extensions whose manifest names "pageServices" answer
// while a page renders, without lib/init or any other extension loaded.
import type { Extension } from '../types'
import { pageServices as pageServices0 } from '@/extensions/general/skatteverket/page-services'

export const PAGE_SERVICES: Record<string, Extension['services']> = {
  'skatteverket': pageServices0,
}
