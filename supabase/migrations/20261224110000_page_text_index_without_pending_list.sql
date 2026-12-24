-- A page's text goes into its search index at once.
--
-- idx_document_pages_tsv kept new entries in a pending list of up to 4 MB
-- (fastupdate, the default of a GIN index), and the insert that filled the
-- list moved all of it into the index: the work of some fifteen hundred
-- pages, charged to one document. It could run into the statement timeout;
-- the document's pages were then not stored, and it waited for its next try.
-- Every search also had to read the whole list.
--
-- Without the list each page pays for its own words, a few milliseconds.
-- PostgreSQL's manual advises this where an even response time matters more
-- than the fastest update.
--
-- The list is emptied first: the setting takes an exclusive lock on the
-- index, held to the end of this migration, and moving a full list takes
-- seconds. What arrives between the two statements stays in the list, where
-- searches find it, until the next vacuum moves it.
SELECT pg_catalog.gin_clean_pending_list('public.idx_document_pages_tsv'::regclass);
ALTER INDEX public.idx_document_pages_tsv SET (fastupdate = off);
