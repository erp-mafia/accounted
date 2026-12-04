-- A company's answer whether Accounted's question agent may ask it about its
-- books, in the app and on WhatsApp (src/lib/questions/consent.ts).
--
-- 1. company_settings.agent_questions_allowed: no by default, so nothing
--    changes for any company until an owner or admin says yes (PATCH
--    /api/settings/agent-questions, browser only: a person answers, never an
--    agent). A list question goes out on WhatsApp only to a company that said
--    yes, and the agent briefing reports the answer.
-- 2. agent_questions_decided_at / agent_questions_decided_by: who answered and
--    when, yes or no; null until someone has. decided_by is the company's
--    record of its answer and is kept when the person's account is erased
--    (tests/pg/account-erasure.pg.test.ts, RETAINED).
-- 3. A yes always says when it was given.
--
-- company_settings holds one row per company: the constraint reads every row
-- at once, which takes milliseconds.
--
-- pg-test: covered-by tests/pg/agent-questions-consent.pg.test.ts

-- Written on every settings save: fail the migration job instead of queueing
-- writes behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS agent_questions_allowed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS agent_questions_decided_at timestamptz,
  ADD COLUMN IF NOT EXISTS agent_questions_decided_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_agent_questions_yes_dated
  CHECK (NOT agent_questions_allowed OR agent_questions_decided_at IS NOT NULL);

COMMENT ON COLUMN public.company_settings.agent_questions_allowed IS
  'Whether Accounted''s question agent may ask the company about its books, in the app and on WhatsApp. Set by an owner or admin in the app only.';
COMMENT ON COLUMN public.company_settings.agent_questions_decided_at IS
  'When agent_questions_allowed was last answered, yes or no; null until someone has.';
COMMENT ON COLUMN public.company_settings.agent_questions_decided_by IS
  'Who last answered agent_questions_allowed.';

NOTIFY pgrst, 'reload schema';
