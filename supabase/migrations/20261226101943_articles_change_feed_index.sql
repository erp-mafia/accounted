-- Change feed index for the article register.
--
-- GET /api/v1/companies/{id}/articles?updated_since=... reads one company's
-- articles by (updated_at, id) exactly as the lists of 20261207234000 and
-- 20261211010843 do. The two company indexes on articles start with the
-- company alone or with its active articles by name, so each poll would read
-- and sort the whole register, which an import can fill with thousands of
-- products. updated_at is kept by the update_updated_at_column() BEFORE
-- UPDATE trigger (set_updated_at_articles).
--
-- Plain CREATE INDEX, as in 20261207234000: lock_timeout limits the wait to
-- acquire the SHARE lock, and past it the migration fails whole and is run
-- again (IF NOT EXISTS). A session setting, not a transaction's: a self-hosted
-- install runs this file through psql, one transaction per statement.
SET lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS idx_articles_company_updated_at
  ON public.articles (company_id, updated_at, id);

RESET lock_timeout;
