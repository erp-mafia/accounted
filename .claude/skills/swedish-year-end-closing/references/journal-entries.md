# Specific Closing Journal Entries (Bokslutstransaktioner)

All entries dated on balance sheet date (e.g., 2025-12-31). These are the core entries a software system must generate.

<!-- toc -->
**Contents**

- [Salary accruals](#salary-accruals)
- [Vacation pay accruals](#vacation-pay-accruals)
- [Social fees on accrued salary and vacation](#social-fees-on-accrued-salary-and-vacation)
- [Depreciation (example: machinery)](#depreciation-example-machinery)
- [Överavskrivningar (excess tax depreciation)](#överavskrivningar-excess-tax-depreciation)
- [Inventory increase](#inventory-increase)
- [Prepaid expenses (e.g., insurance covering next year)](#prepaid-expenses-eg-insurance-covering-next-year)
- [Accrued income (work performed, invoice pending)](#accrued-income-work-performed-invoice-pending)
- [Deferred revenue (advance payment for future service)](#deferred-revenue-advance-payment-for-future-service)
- [Accrued audit/accounting fees](#accrued-auditaccounting-fees)
- [Foreign-currency items at balansdagen (valutaomräkning)](#foreign-currency-items-at-balansdagen-valutaomräkning)
- [Periodiseringsfond avsättning (AB, 25% of 400,000 = 100,000)](#periodiseringsfond-avsättning-ab-25-of-400000--100000)
- [Tax provision (AB, taxable profit 500,000 × 20.6% = 103,000)](#tax-provision-ab-taxable-profit-500000--206--103000)
- [Result closing (AB, profit 397,000 after tax)](#result-closing-ab-profit-397000-after-tax)
- [Result closing (Enskild firma, profit)](#result-closing-enskild-firma-profit)
- [New year opening: carry forward previous year result (AB)](#new-year-opening-carry-forward-previous-year-result-ab)
- [New year opening: consolidate equity (Enskild firma)](#new-year-opening-consolidate-equity-enskild-firma)
- [Särskild löneskatt on pension provisions](#särskild-löneskatt-on-pension-provisions)

<!-- /toc -->

## Salary accruals
December salary earned but paid in January:
```
Debit  7010  Löner till kollektivanställda
Credit 2910  Upplupna löner
```
Alternatives: 7210 (tjänstemän), 7220 (företagsledare).

## Vacation pay accruals
Year-end adjustment of semesterlöneskuld:
```
Debit  7090  Förändring av semesterlöneskuld
Credit 2920  Upplupna semesterlöner
```
Book the difference between calculated vacation pay liability at year-end and opening balance of 2920.

## Social fees on accrued salary and vacation
```
Debit  7510  Lagstadgade sociala avgifter
Credit 2940  Beräknade upplupna sociala avgifter
```
Calculate as: (upplupen lön + upplupen semester) × **31.42%**

## Depreciation (example: machinery)
```
Debit  7831  Avskrivningar på maskiner
Credit 1219  Ack. avskrivningar maskiner
```
Repeat per asset category with appropriate account pairs.

## Överavskrivningar (excess tax depreciation)
```
Debit  8853  Förändring av överavskrivningar maskiner & inventarier
Credit 2153  Ack. överavskrivningar maskiner & inventarier
```

## Inventory increase
```
Debit  1460  Lager av handelsvaror
Credit 4960  Förändring av lager av handelsvaror
```
For decrease: reverse the entry. Use the account matching the stock type: **4910** råvaror, **4920** tillsatsmaterial och förnödenheter, **4950** färdiga varor, **4960** handelsvaror. (4990 is a software convention, not a BAS account.)

## Prepaid expenses (e.g., insurance covering next year)
```
Debit  1730  Förutbetalda försäkringspremier
Credit 6310  Företagsförsäkringar
```
Reversal on January 1 mirrors the entry. Similar for 1710 (rent), 1790 (other).

## Accrued income (work performed, invoice pending)
```
Debit  1790  Övriga förutbetalda kostnader och upplupna intäkter
Credit 3010  Försäljning
```
Booked without moms; moms recognized when invoice is issued.

## Deferred revenue (advance payment for future service)
```
Debit  3010  Försäljning
Credit 2970  Förutbetalda intäkter
```
Recognized monthly: Debit 2970 / Credit 3010.

## Accrued audit/accounting fees
```
Debit  6420  Revision och bokslut
Credit 2992  Beräknat arvode för revision
```

## Foreign-currency items at balansdagen (valutaomräkning)
Monetary items in foreign currency are translated at balansdagens kurs (ÅRL 4 kap 13 §; see `closing-process.md`, Phase 1). The account for the difference follows the item's nature.

Kundfordran in EUR valued up (rörelsekaraktär):
```
Debit  1510  Kundfordringar
Credit 3960  Valutakursvinster på fordringar och skulder av rörelsekaraktär
```
A loss: Debit 7960, Credit 1510. A leverantörsskuld that grows: Debit 7960, Credit 2440.

Valutakonto in EUR valued up (financial item), e.g. 10 000 EUR carried at 112 000 SEK, balansdagens kurs 11,50 = 115 000 SEK:
```
Debit  1932  Bankkonto EUR (or 1980 Valutakonton)   3 000
Credit 8331  Valutakursvinster på kortfristiga fordringar och placeringar   3 000
```
A loss: Debit 8336 Valutakursförluster på kortfristiga fordringar och placeringar, Credit the bank account. A loan in foreign currency: 8431 vinst / 8436 förlust (8430 Valutakursdifferenser på skulder).

## Periodiseringsfond avsättning (AB, 25% of 400,000 = 100,000)
```
Debit  8811  Avsättning till periodiseringsfond
Credit 2126  Periodiseringsfond tax year 2026
```
Återföring of oldest fund:
```
Debit  2120  Periodiseringsfond [oldest year]
Credit 8819  Återföring från periodiseringsfond
```

## Tax provision (AB, taxable profit 500,000 × 20.6% = 103,000)
```
Debit  8910  Skatt som belastar årets resultat
Credit 2512  Beräknad inkomstskatt
```

## Result closing (AB, profit 397,000 after tax)
```
Debit  8999  Årets resultat
Credit 2099  Årets resultat
```

## Result closing (Enskild firma, profit)
```
Debit  8999  Årets resultat
Credit 2019  Årets resultat, delägare 1
```

## New year opening: carry forward previous year result (AB)
```
Debit  2099  Årets resultat (previous year)
Credit 2098  Vinst/förlust från föregående år
```
After bolagsstämma:
```
Debit  2098  Vinst/förlust från föregående år
Credit 2091  Balanserad vinst eller förlust
```

## New year opening: consolidate equity (Enskild firma)
Zero all of 2011-2019 into 2010:
```
Debit  2010  Eget kapital (for net credits from sub-accounts)
Credit 2011  Egna varuuttag
Credit 2013  Övriga egna uttag (incl. ägarens egna skatter; some programs use a
             non-standard 2012 for these, official BAS has no 2012)
Debit  2017  Årets kapitaltillskott (reverse into 2010)
Debit  2018  Övriga egna insättningar (reverse into 2010)
Debit  2019  Årets resultat (reverse into 2010)
```
(Direction depends on whether sub-accounts have debit or credit balances.)

## Särskild löneskatt on pension provisions
```
Debit  7533  Särskild löneskatt
Credit 2514  Beräknad särskild löneskatt
```
Rate: **24.26%** on pension costs.