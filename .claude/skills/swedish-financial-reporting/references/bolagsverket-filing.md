# Bolagsverket Filing Requirements

## Table of Contents
1. What must be filed
2. Filing deadlines
3. Förseningsavgifter
4. Escalation and tvångslikvidation
5. Digital filing and iXBRL
6. Revisionsplikt gränsvärden
7. Filing by entity type

---

## 1. What must be filed

### Aktiebolag
- Årsredovisning (förvaltningsberättelse, resultaträkning, balansräkning, noter, kassaflödesanalys if required)
- Revisionsberättelse (if revisor exists)
- **Fastställelseintyg**: certification that RR and BR were adopted at årsstämma, with date and resolution on resultatdisposition
- Koncernredovisning and koncernrevisionsberättelse if obligated parent company

### Ekonomisk förening (FY beginning 2025-01-01+)
ALL ekonomiska föreningar must file årsredovisning and revisionsberättelse with Bolagsverket. Previously only larger ones were required to.

### Handelsbolag with juridisk person as partner
Årsredovisning filed within **6 months** (not 7) from FY end.

### Stiftelser
Filed with **Länsstyrelsen** (not Bolagsverket) within **6 months**.

---

## 2. Filing deadlines

Core rule: for an aktiebolag, bestyrkta kopior of the årsredovisning, with the fastställelseintyg, and of the revisionsberättelse when there is one, must reach Bolagsverket within one month after the årsstämma adopted the balans- and resultaträkning (ÅRL 8 kap. 3 §). If they have not arrived **within 7 months** from räkenskapsårets slut, a förseningsavgift is charged (ÅRL 8 kap. 6 §). Bolagsverket has **no legal authority to grant extensions**.

### Calendar year AB (Dec 31 FY end)
Deadline: **July 31** of following year.

### Brutet räkenskapsår
7-month rule applies from whatever date FY ends:
- FY ending Jun 30 → deadline Jan 31
- FY ending Aug 31 → deadline Mar 31

### Internal timeline
- Prepare årsredovisning within ~4.5 months
- If revisor: ready at least 6 weeks before AGM for audit
- AGM within 6 months from FY end
- File within 1 month after AGM
- Total max 7 months

### Continued AGM (fortsatt bolagsstämma)
If properly reported, filing deadline extends to **9 months**.

---

## 3. Förseningsavgifter

Legal reference: ÅRL 8:6-6 a §§. Three fees at escalating intervals.

### FY beginning 2025-01-01 or later (current regime)

| | Privat AB & ekon. förening | Publikt AB |
|---|---|---|
| Avgift 1 (day 1 late) | 7,500 SEK | 15,000 SEK |
| Avgift 2 (+2 months) | 7,500 SEK | 15,000 SEK |
| Avgift 3 (+2 more months) | 15,000 SEK | 30,000 SEK |
| **Total max** | **30,000 SEK** | **60,000 SEK** |

### Legacy amounts (FY beginning before 2025-01-01)
- Privat AB: 5,000 + 5,000 + 10,000 = 20,000 SEK
- Publikt AB: 10,000 + 10,000 + 20,000 = 40,000 SEK

Förseningsavgifter are **ej skattemässigt avdragsgilla**. Unpaid amounts sent to Kronofogden.

---

## 4. Escalation and tvångslikvidation

Timeline from FY end:

| Time | Event |
|---|---|
| 7 months + 1 day | Förseningsavgift 1 |
| 9 months | Förseningsavgift 2 |
| 11 months | Förseningsavgift 3 AND Bolagsverket can issue **föreläggande om likvidation** (ABL 25:11 §) |
| After föreläggande | Company must rectify within set deadline or Bolagsverket decides on **tvångslikvidation** and appoints likvidator |
| 15 months | If årsredovisning/revisionsberättelse still not filed: board members and VD become jointly **personally liable** for company obligations arising from then on (ÅRL 8:12 §). Not liable if the failure was not due to their negligence; no liability for obligations arising after the documents reach Bolagsverket. |

Additionally:
- Failure to prepare årsredovisning within 6 months can constitute **bokföringsbrott** (BrB) regardless of filing
- Bolagsverket can issue **vitesförelägganden** against individual board members and VD (ÅRL 8:13 §)

---

## 5. Digital filing and iXBRL

### Availability
Digital filing available since 2018 for K2 AB; for K3 AB since December 2018, when the final K3 taxonomy for aktiebolag was published (Bolagsverket's K3 taxonomy guide), and for K3 koncernredovisning since February 2021. Remains **voluntary**; paper filing still accepted (post to Bolagsverket Årsredovisningar, SE-851 98 Sundsvall).

Currently supported only for **aktiebolag using K2 or K3**. Not yet available for: handelsbolag, ekonomiska föreningar, stiftelser.

### iXBRL technical requirements
- Format: **Inline XBRL (iXBRL) version 1.1**
- Files must be valid XHTML with embedded XBRL tags
- Extension: **.xhtml**
- Encoding: **UTF-8**
- Max size: **5 MB**
- Images: JPEG, SVG, GIF, PNG only
- No scripts allowed

### Taxonomy
Developed by BFN, Skatteverket, Finansinspektionen, SCB, Bolagsverket, FAR. Published at **taxonomier.se**.
- K2 taxonomies (aktiebolag, ekonomiska föreningar, handels- och kommanditbolag, filialer): current FINAL version **2024-09-12**
- K3 taxonomies (årsredovisning and koncernredovisning, aktiebolag): current FINAL version **2021-10-31**
- Version **2026-08-31** (updates published 2026-09-09, arkitekturbeskrivning 2.9): normgivningsrelaterade updates of the K2 årsredovisning taxonomy, minor adjustments to K3 års- och koncernredovisning, new INK2-4 versions and BAS 2026. Check taxonomier.se for the version to use for a given FY.
- Upload types in the filing API (lämna in årsredovisning 2.1, `typ`): `arsredovisning_komplett` (with the revisionsberättelse in the same file, or none required), `arsredovisning_kompletteras` (the årsredovisning now, the revisionsberättelse as a separate file), and `revisionsberattelse` (that separate file).

### Filing process
1. Software generates iXBRL file and uploads to Bolagsverket's "Eget utrymme"
2. Styrelseledamot or VD logs in with **BankID** to digitally sign fastställelseintyg
3. Årsredovisning not considered filed until fastställelseintyg is signed
4. Bolagsverket validates company name, signatory registration, etc. automatically

---

## 6. Revisionsplikt gränsvärden

Per ABL 9:1 §, a private AB may opt out of audit if it does NOT exceed **2 of 3** thresholds during **each of the two most recent FY**:

| Criterion | Threshold |
|---|---|
| Medelantal anställda | > 3 |
| Balansomslutning | > 1,500,000 SEK |
| Nettoomsättning | > 3,000,000 SEK |

Opt-out must be registered in bolagsordning. For parent companies, assessed at GROUP level.

### Always-audited entities
Publika AB, börsnoterade, banks, insurance companies, SVB-bolag, advokataktiebolag, municipally owned AB.

Thresholds unchanged since 2010. SOU 2021:60 recommended raising them but there is no legislative change as of September 2026; the ÅRL size thresholds (ÅRL 1:3) are also unchanged. The inquiry on company categories in ÅRL (Ju 2025:11) reported in SOU 2026:59 (2026-09-30): it proposes a new category mikroföretag (medelantal anställda 3, balansomslutning 1.5 MSEK, nettoomsättning 3 MSEK) with fewer disclosures, and reliefs for medelstora företag, to apply from the FY beginning after 2027-12-31. A proposal, not law.

---

## 7. Filing by entity type

| Entity type | Must file ÅR? | Filed with | Deadline | Revisionsberättelse? | Digital? |
|---|---|---|---|---|---|
| Privat AB | Always | Bolagsverket | 7 months | If revisor exists | Yes (K2/K3) |
| Publikt AB | Always | Bolagsverket | 7 months | Always | Yes (K2/K3) |
| Ekon. förening (FY 2025+) | All | Bolagsverket | 7 months | Yes (always has revisor) | Not yet |
| HB (jur. person partner) | Yes | Bolagsverket | **6 months** | If revisionsplikt | Not yet |
| Stiftelse | Yes | **Länsstyrelsen** | **6 months** | Most have revisionsplikt | Not yet |