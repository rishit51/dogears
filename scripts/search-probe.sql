BEGIN;
CREATE TABLE search_probe (id bigint PRIMARY KEY, book_id uuid, content text);
INSERT INTO search_probe VALUES
 (1, gen_random_uuid(), 'lighthouse keeper'),
 (2, gen_random_uuid(), 'dark sea');
CREATE INDEX probe_idx ON search_probe USING paradedb (id, book_id, content);
DO $$
BEGIN
 IF (SELECT array_agg(id) FROM search_probe WHERE content @@@ 'lighthouse')
    IS DISTINCT FROM ARRAY[1::bigint] THEN
   RAISE EXCEPTION 'Unexpected search result';
 END IF;
END $$;
ROLLBACK;
