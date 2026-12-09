export default {
  rule: 'company-vat-number-on-filing',
  says: "The company's own momsregistreringsnummer on a filing is the stored number when it reads as SE and 12 digits, else the one its organisationsnummer gives.",
  home: 'src/lib/vat/vat-number.ts: companyVatNumber',
  why: "The periodisk sammanställning file wrote the 10-digit organisationsnummer where Skatteverket's SKV574008 format asks for the 12-digit momsregistreringsnummer, so the e-tjänst refused every file.",
  match: [/\bvat_?[nN]umber\b[^;]*(\|\||\?\?)\s*deriveSwedishVatNumber\(/],
  sanctioned: ['lib/vat/vat-number.ts'],
}
