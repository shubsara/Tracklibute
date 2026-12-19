-- Email body retention: clear the plain-text body of synced emails older than
-- N days (EMAIL_BODY_RETENTION_DAYS, default 30). Metadata, recipients and the
-- short snippet stay, so threads, activity and health signals keep working.
ALTER TABLE "email_messages" ADD COLUMN "body_purged_at" TIMESTAMPTZ(3);

CREATE INDEX "email_messages_received_at_idx" ON "email_messages"("received_at");

-- Runs across every organization and mailbox (including disconnected Gmail
-- integrations, whose stored messages are kept), so it is SECURITY DEFINER.
-- The cutoff is computed here from now(): the runtime role cannot pass a
-- future date to wipe recent bodies. At least 1 day is always kept.
CREATE FUNCTION purge_expired_email_bodies(p_retention_days integer, p_limit integer)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  v_count integer;
BEGIN
  WITH due AS (
    SELECT id
      FROM email_messages
     WHERE body_text IS NOT NULL
       AND received_at < now() - make_interval(days => greatest(p_retention_days, 1))
     ORDER BY received_at
     LIMIT least(greatest(p_limit, 1), 5000)
     FOR UPDATE SKIP LOCKED
  )
  UPDATE email_messages m
     SET body_text = NULL,
         body_truncated = false,
         body_purged_at = now(),
         updated_at = now()
    FROM due
   WHERE m.id = due.id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$$;

REVOKE ALL ON FUNCTION purge_expired_email_bodies(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_expired_email_bodies(integer, integer) TO tracklibute_app;
