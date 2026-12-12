/**
 * Reading ISO 20022 XML (camt.053 statements, camt.054 notifications) with no
 * XML dependency: the lookups the parsers need, by element name.
 *
 * The readers are textual. An element is found by its exact name and its
 * first closing tag, so a name that nests inside itself (<Id> inside <Id>)
 * is never asked for directly: ask for the unambiguous parent first
 * (<Othr>, <OrgId>) and read the child inside it.
 */
import { bankBookingDay } from '@/lib/dates/iso'
import { extractNestedText } from '@/lib/xml/read'

export {
  stripNamespacePrefixes,
  plainXml,
  decodeXmlEntities,
  extractElements,
  extractTextContent,
  extractAllText,
  extractNestedText,
} from '@/lib/xml/read'

/** An amount element as written: the xs:decimal text and its Ccy attribute. */
export interface XmlAmount {
  value: string
  currency: string | null
}

/**
 * The first occurrence of an amount element (<Amt Ccy="SEK">1234.56</Amt>;
 * `tagName` for its named siblings, <RmtdAmt> or <CdtNoteAmt>). The name
 * matches exactly: <Amt> never reads <RmtdAmt>.
 */
export function extractAmount(xml: string, tagName = 'Amt'): XmlAmount | null {
  const match = xml.match(new RegExp(`<${tagName}(\\s[^>]*)?>([^<]+)</${tagName}>`, 'i'))
  const value = match?.[2]?.trim()
  if (!value) return null
  const currency = match?.[1]?.match(/\sCcy\s*=\s*["']([^"']+)["']/i)?.[1] ?? null
  return { value, currency: currency ? currency.toUpperCase() : null }
}

/**
 * The calendar date of <BookgDt> or <ValDt>: an ISODate in <Dt>, or the
 * ISODateTime in <DtTm>, as the Swedish day (bankBookingDay). A local time is
 * read as written; a time with an offset is the day it fell on in Stockholm.
 */
export function extractEntryDate(entry: string, parentTag: string): string | null {
  return bankBookingDay(extractNestedText(entry, parentTag, 'Dt') || extractNestedText(entry, parentTag, 'DtTm'))
}
