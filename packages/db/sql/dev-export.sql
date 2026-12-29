-- dev-export.sql: what the development copy may read of production (applied as migrator, after grants.sql).
--
-- The development copy (EBT_APP_MODE=development, apps/worker/src/dev-sync.ts) shows the live program, prizes and leaderboard. Its one
-- login on this database is a member of dev_export, and dev_export may do exactly one thing: call public.dev_export(). No table, no
-- other function, nothing that writes (the function is STABLE, which PostgreSQL enforces: no INSERT, UPDATE or DELETE inside).
--
-- What leaves is decided HERE, not by the reader:
--   - players only in the masked form of the public leaderboard: mask_name and mask_phone_tail, under an id that is a hash of the player's.
--     Every eligible one, also below the places the page shows, because a tester's own rank counts them;
--   - of questions only the position, points and timer (scores need them). NEVER the text, the options or the correct answer: the
--     contest is live and has prizes;
--   - no order, buyer, e-mail, secret, pixel id, adnet, landing-page key or domain, no draft program and no unpublished legal page.
SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', false);

CREATE OR REPLACE FUNCTION public.dev_export()
  RETURNS jsonb
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  WITH live AS (SELECT p.* FROM public.programs p WHERE p.status = 'published'),
       sold AS (SELECT pr.* FROM public.products pr WHERE EXISTS (SELECT 1 FROM live WHERE live.product_id = pr.id)),
       sets AS (SELECT s.* FROM public.trivia_sets s JOIN live ON live.id = s.program_id),
       tiers AS (SELECT t.* FROM public.prize_tiers t JOIN live ON live.id = t.program_id),
       files AS (
         SELECT u.* FROM public.uploads u
          WHERE u.id IN (SELECT pdf_upload_id FROM sold UNION SELECT banner_upload_id FROM live
                         UNION SELECT thumbnail_upload_id FROM sets UNION SELECT image_upload_id FROM tiers))
  SELECT jsonb_build_object(
    'v', 1,
    'uploads', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'kind', f.kind, 'storage_path', f.storage_path,
        'content_type', f.content_type, 'size_bytes', f.size_bytes, 'sha256', encode(f.sha256, 'hex'))), '[]') FROM files f),
    'products', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'title', s.title, 'price_idr', s.price_idr,
        'pdf_upload_id', s.pdf_upload_id, 'active', s.active)), '[]') FROM sold s),
    'programs', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'product_id', l.product_id, 'slug', l.slug, 'name', l.name,
        'sales_start_at', l.sales_start_at, 'sales_end_at', l.sales_end_at, 'grace_days', l.grace_days,
        'default_points', l.default_points, 'default_timer_seconds', l.default_timer_seconds,
        'leaderboard_top_n', l.leaderboard_top_n, 'banner_upload_id', l.banner_upload_id)), '[]') FROM live l),
    'sets', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'program_id', s.program_id, 'position', s.position,
        'title', s.title, 'thumbnail_upload_id', s.thumbnail_upload_id)), '[]') FROM sets s),
    'questions', (SELECT coalesce(jsonb_agg(jsonb_build_object('set_id', q.set_id, 'position', q.position, 'points', q.points,
        'timer_seconds', q.timer_seconds)), '[]') FROM public.questions q JOIN sets s ON s.id = q.set_id),
    'prize_tiers', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'program_id', t.program_id, 'rank_from', t.rank_from,
        'rank_to', t.rank_to, 'name', t.name, 'description', t.description, 'image_upload_id', t.image_upload_id,
        'value_idr', t.value_idr)), '[]') FROM tiers t),
    'legal_pages', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'program_id', g.program_id, 'kind', g.kind,
        'version', g.version, 'title', g.title, 'body', g.body, 'published_at', g.published_at)), '[]')
        FROM public.legal_pages g JOIN live ON live.id = g.program_id WHERE g.published_at IS NOT NULL),
    'templates', (SELECT coalesce(jsonb_agg(jsonb_build_object('key', m.key, 'channel', m.channel, 'locale', m.locale,
        'subject', m.subject, 'body', m.body)), '[]') FROM public.message_templates m),
    'landing_pages', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', lp.id, 'name', lp.name, 'program_id', lp.program_id,
        'active', lp.active, 'version', v.version) ORDER BY lp.created_at, lp.id), '[]')
        FROM public.landing_pages lp JOIN live ON live.id = lp.program_id
        JOIN public.lp_versions v ON v.id = lp.current_version_id AND v.landing_page_id = lp.id
       WHERE lp.hosting = 'zip' AND lp.active),
    'paid_wording', (SELECT a.value FROM public.app_settings a WHERE a.key = 'order_page.paid_wording'),
    'cs_contact', (SELECT jsonb_build_object('whatsapp', c.whatsapp, 'email', c.email, 'hours', c.hours) FROM public.cs_contact c WHERE c.id = 1),
    'players', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', md5('ebooktrivia/dev-export/v1|' || pp.player_id::text)::uuid, 'program_id', pp.program_id,
        'masked_name', public.mask_name(pl.name), 'masked_phone', public.mask_phone_tail(pl.phone), 'first_paid_at', pp.first_paid_at,
        'score', st.score, 'total_ms', st.total_ms, 'sets_completed', st.sets_completed, 'finished_at', st.finished_at)), '[]')
        FROM public.player_programs pp
        JOIN live ON live.id = pp.program_id
        JOIN public.players pl ON pl.id = pp.player_id
        LEFT JOIN public.player_program_stats st ON st.player_id = pp.player_id AND st.program_id = pp.program_id
       WHERE pp.eligible)
  )
$fn$;

REVOKE ALL ON FUNCTION public.dev_export() FROM PUBLIC, public_rw, admin_rw, worker_rw, internal_rw;
GRANT EXECUTE ON FUNCTION public.dev_export() TO dev_export;
