-- =============================================================================
-- company_invitations, team_invitations: the invited person asked for a new link
--
-- An invitation's link lives 24 hours. The inviter re-sends it from the members
-- list; since this change the invited person can also ask for a new link on the
-- expired page (POST /api/team/accept/new-link), which is mailed to the address
-- on the invitation. A re-send is kept on the row itself (invited_by,
-- expires_at); this column keeps when the invited person last did it
-- themselves, so the members list can say so to the inviter. Written in the
-- same UPDATE that replaces the link. Null: only the inviter has sent it.
--
-- A nullable column without a default on two small tables: no rewrite, and the
-- policies and grants of the tables already cover it.
--
-- pg-test: tests/pg/invitee-asked-for-link.pg.test.ts
-- =============================================================================

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_invitations
  ADD COLUMN IF NOT EXISTS invitee_asked_for_link_at timestamptz;

ALTER TABLE public.team_invitations
  ADD COLUMN IF NOT EXISTS invitee_asked_for_link_at timestamptz;

COMMENT ON COLUMN public.company_invitations.invitee_asked_for_link_at IS
  'When the invited person last had a new link sent to themselves from the expired invitation page. Null: only the inviter has sent it.';
COMMENT ON COLUMN public.team_invitations.invitee_asked_for_link_at IS
  'When the invited person last had a new link sent to themselves from the expired invitation page. Null: only the inviter has sent it.';

NOTIFY pgrst, 'reload schema';
