/**
 * The inkomstdeklaration as XBRL for Skatteverket's API Inkomstdeklaration 2-4:
 * the instance of a declaration (buildInk2Xbrl), the taxonomy version of a
 * räkenskapsår (taxonomyFor) and the element of each field code
 * (incomeTaxXbrlTaxonomy). Nothing here calls Skatteverket.
 */
export {
  buildInk2Xbrl,
  ink2XbrlTaxonomyFor,
  IncomeTaxXbrlPeriodNotSupportedError,
  IncomeTaxXbrlRefusedError,
} from './ink2-xbrl'
export { taxonomyFor, TAXONOMY_USAGE_PERIODS, type TaxonomyUsagePeriod } from './taxonomy'
export {
  incomeTaxXbrlTaxonomy,
  incomeTaxXbrlVersions,
  type FieldCodeRole,
  type IncomeTaxForm,
  type IncomeTaxXbrlElement,
  type IncomeTaxXbrlTaxonomy,
} from './element-map'
