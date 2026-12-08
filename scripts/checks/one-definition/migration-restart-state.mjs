export default {
  rule: 'migration-restart-state',
  says: 'Whether Gör om migrering is open, open after the owner\'s own steps, or closed is read from the reset eligibility by migrationRestartFrom; a door that offers the restart beside a replace or an undo asks it.',
  home: 'src/lib/import/migration-restart.ts: migrationRestartFrom',
  why: 'Every redo of an import offered only the storno track, and a door that read the eligibility for itself would sort its blockers into steps and closures its own way.',
  match: [/'get_company_migration_reset_eligibility'/],
  sanctioned: ['lib/import/migration-restart-read.ts'],
  allowed: {
    'app/api/company/[id]/migration-reset/route.ts': 'the owner\'s preview for the reset dialog, which lists every blocker as it is.',
  },
}
