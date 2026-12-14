# Reference materials

Versioned upstream documents used to validate generated accounting reports:

- `bokslut/taxonomi/`: taxonomy package and element lists consumed by `npm run taxonomy:generate` and checked by `npm run taxonomy:check`.
- `bokslut/exempel/`: the official annual-report example used by the iXBRL golden tests.
- `inkomstdeklaration/`: Skatteverket's INK2 and INK3 workbooks ("Presentation av taxonomins innehåll och utformning") and its table of användningsperioder per taxonomy version, consumed by `npx tsx scripts/generate-income-tax-xbrl-map.ts` (the element maps behind direct filing of INK2 and INK3 through Skatteverket's API Inkomstdeklaration 2-4) and checked by its unit test.

Keep these files byte-identical to their upstream originals. They are maintained build and test inputs.
