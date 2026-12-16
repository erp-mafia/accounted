-- =============================================================================
-- company_invitations, team_invitations: the invited person asked for a new link
--
-- An invitation's link lives 24 hours. The inviter re-sends it from the members
-- list; since this change the invited person can also ask for a new link on the
-- expired page (POST /api/team/accept/new-link), which is mailed to the address
-- on the invitation, at most 30 days after the last link the inviter sent ran
-- out. A re-send is kept on the row itself (invited_by, expires_at), and so is
-- this:
--
-- 1. invitee_asked_for_link_at: when the link in force was sent at the invited
--    person's request, so the members list can say so to the inviter.
-- 2. inviter_link_expired_at: when the last link the inviter sent ran out. A
--    renewal moves expires_at, so the 30 days are counted from here: asking
--    again never extends them.
--
-- Both are written in the UPDATE that replaces the link, and both are null
-- while the link in force is one the inviter sent (expires_at is then its own).
--
-- Nullable columns without a default on two small tables: no rewrite, and the
-- policies and grants of the tables already cover them.
--
-- pg-test: tests/pg/invitee-new-link.pg.test.ts
-- =============================================================================

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_invitations
  ADD COLUMN IF NOT EXISTS invitee_asked_for_link_at timestamptz,
  ADD COLUMN IF NOT EXISTS inviter_link_expired_at timestamptz;

ALTER TABLE public.team_invitations
  ADD COLUMN IF NOT EXISTS invitee_asked_for_link_at timestamptz,
  ADD COLUMN IF NOT EXISTS inviter_link_expired_at timestamptz;

COMMENT ON COLUMN public.company_invitations.invitee_asked_for_link_at IS
  'When the link in force was sent at the invited person''s own request. Null: the inviter sent it.';
COMMENT ON COLUMN public.team_invitations.invitee_asked_for_link_at IS
  'When the link in force was sent at the invited person''s own request. Null: the inviter sent it.';
COMMENT ON COLUMN public.company_invitations.inviter_link_expired_at IS
  'When the last link the inviter sent ran out, kept while the invited person renews it: the 30 days they may do so count from here. Null: expires_at is the inviter''s own link.';
COMMENT ON COLUMN public.team_invitations.inviter_link_expired_at IS
  'When the last link the inviter sent ran out, kept while the invited person renews it: the 30 days they may do so count from here. Null: expires_at is the inviter''s own link.';

NOTIFY pgrst, 'reload schema';
