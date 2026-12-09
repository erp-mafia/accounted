export default {
  rule: 'agm-held',
  says: 'The årsstämma is held once its date and decision are saved and none of the date checks the filing runs stops the date; a stämma held late is held, flagged.',
  home: 'src/lib/bokslut/arsredovisning/agm-date-checks.ts: isAgmHeld',
  why: 'Step 9, the one-page view and the flow step statuses each combined the recorded check with the date checks in their own way, so a saved future date read as held in the step list and as wrong in step 9.',
  match: [/agmDateIssues\([^)]*\)\s*\.some\(/],
  sanctioned: ['lib/bokslut/arsredovisning/agm-date-checks.ts'],
}
