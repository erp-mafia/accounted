-- WhatsApp: a number linked to a company instead of to a person.
--
-- A byrå keeps the books for customers who have no login of their own. A
-- member of the company mints a code for the company and sends the wa.me
-- link to the customer; the number that sends the code is bound to that one
-- company. Personal links (user_id set) are unchanged: every query that
-- reads a link by its person filters on user_id, and a company link has
-- none, so it can never appear among a person's links, their companies or
-- their questions.
--
-- whatsapp_link_codes.company_id: set on a code minted for a company.
-- whatsapp_phone_links.company_id: the one company the number files into.
-- whatsapp_phone_links.created_by: the member who minted the code. Receipts
-- are filed on their behalf, and only while they are still a member of the
-- company.

ALTER TABLE public.whatsapp_link_codes
  ADD COLUMN company_id uuid REFERENCES public.companies(id) ON DELETE CASCADE;

CREATE INDEX idx_whatsapp_link_codes_company
  ON public.whatsapp_link_codes (company_id)
  WHERE company_id IS NOT NULL;

ALTER TABLE public.whatsapp_phone_links
  ADD COLUMN company_id uuid REFERENCES public.companies(id) ON DELETE CASCADE,
  ADD COLUMN created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ALTER COLUMN user_id DROP NOT NULL,
  ADD CONSTRAINT whatsapp_phone_links_person_or_company
    CHECK ((user_id IS NULL) <> (company_id IS NULL));

CREATE INDEX idx_whatsapp_phone_links_company_active
  ON public.whatsapp_phone_links (company_id)
  WHERE company_id IS NOT NULL AND revoked_at IS NULL;

NOTIFY pgrst, 'reload schema';
