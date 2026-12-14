export default {
  rule: 'registry-registration-missing-from-setting',
  says: "A registration the company's registry snapshot names (moms, F-skatt) while the saved setting says no is shown where the setting is read, and only the register's yes counts.",
  home: 'src/lib/company/registry-registrations.ts: registrationMissingFromSetting',
  why: 'A refreshed snapshot said momsregistrerad while the setting stayed off since signup, so invoices said the company was not VAT-registered and no screen said the register disagreed; a second copy would also read the register\'s stored false as an answer.',
  match: [
    /\b(registration|[Rr]egistr\w*)\??\.(vat|fTax)\b\s*===\s*true[^;]*&&[^;]*\b(vat_registered|f_skatt|vatRegistered|fSkatt)\b\s*===\s*false/,
    /\b(vat_registered|f_skatt|vatRegistered|fSkatt)\b\s*===\s*false[^;]*&&[^;]*\b(registration|[Rr]egistr\w*)\??\.(vat|fTax)\b\s*===\s*true/,
  ],
  sanctioned: ['lib/company/registry-registrations.ts'],
}
