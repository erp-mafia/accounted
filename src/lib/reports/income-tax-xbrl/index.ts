/**
 * The inkomstdeklaration as XBRL for Skatteverket's API Inkomstdeklaration 2-4:
 * the instance of a declaration (buildInk2Xbrl, buildInk3Xbrl), the deklarationspaket it is
 * sent in (buildIncomeTaxPackage), the taxonomy version of a räkenskapsår
 * (taxonomyFor) and the element of each field code (incomeTaxXbrlTaxonomy).
 * Nothing here calls Skatteverket.
 */
export {
  buildInk2Xbrl,
  ink2XbrlTaxonomyFor,
  IncomeTaxXbrlPeriodNotSupportedError,
  IncomeTaxXbrlRefusedError,
  withoutSruAddressProblem,
} from './ink2-xbrl'
export { buildInk3Xbrl, INK3_FIRST_PAGE_CODES, ink3XbrlTaxonomyFor } from './ink3-xbrl'
export { buildIncomeTaxPackage, INCOME_TAX_PACKAGE_MAX_CHARACTERS, type IncomeTaxPackage } from './package'
export { taxonomyFor, TAXONOMY_USAGE_PERIODS, type TaxonomyUsagePeriod } from './taxonomy'
export {
  incomeTaxXbrlTaxonomy,
  incomeTaxXbrlVersions,
  type FieldCodeRole,
  type IncomeTaxXbrlCode,
  type IncomeTaxForm,
  type IncomeTaxXbrlElement,
  type IncomeTaxXbrlTaxonomy,
} from './element-map'
