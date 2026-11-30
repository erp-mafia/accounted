-- corporate_decisions.kind: add val_ordforande_vd, the board's choice of
-- its chair (ABL 8 kap. 17 §) or of the verkställande direktör (8 kap.
-- 27 §), recorded in a board meeting's minutes. It names one person and one
-- role, and when an owner or admin signs the minutes it changes only that
-- role (src/lib/bolaget/meetings/rules.ts planRoleEffects); val_styrelse
-- stays the bolagsstämma's election of the whole board (8 kap. 8 §).
--
-- The CHECK only grows: the list is the one 20261030010000 created plus the
-- new kind, so no stored row can fail it. corporate_decisions is small, so
-- it is added NOT VALID and validated in the same file, as the
-- pending_operations expansions are.
--
-- pg-test: tests/pg/corporate-decisions-board-appointment.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.corporate_decisions
  DROP CONSTRAINT IF EXISTS corporate_decisions_kind_check;

ALTER TABLE public.corporate_decisions
  ADD CONSTRAINT corporate_decisions_kind_check CHECK (kind IN (
    'faststallande_rr_br', 'resultatdisposition', 'utdelning', 'ansvarsfrihet',
    'val_styrelse', 'val_revisor', 'val_ordforande_vd', 'arvoden', 'andrad_bolagsordning',
    'nyemission', 'fondemission', 'minskning', 'optioner',
    'aterbetalning_villkorat_tillskott', 'ovrigt'
  )) NOT VALID;

ALTER TABLE public.corporate_decisions
  VALIDATE CONSTRAINT corporate_decisions_kind_check;
