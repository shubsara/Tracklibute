-- Multi-CRM support (HubSpot, Pipedrive, Zoho CRM). Hand-written.

-- 1. One active CRM per organization. The CRM mirror (deals, contacts,
--    companies, owners, stages) and Opportunity Health read a single CRM, so
--    a second CRM can only be connected after the first is disconnected.
CREATE UNIQUE INDEX integrations_one_active_crm_per_org
  ON integrations (organization_id)
  WHERE owner_user_id IS NULL
    AND provider IN ('HUBSPOT', 'PIPEDRIVE', 'ZOHO_CRM')
    AND status IN ('CONNECTED', 'REAUTH_REQUIRED', 'ERROR');

-- 2. Cron candidates for every CRM provider (same rules as hubspot_sync_candidates).
CREATE FUNCTION crm_sync_candidates(p_limit integer)
  RETURNS TABLE (integration_id uuid, organization_id uuid, actor_user_id uuid, provider text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT i.id, i.organization_id, app_org_system_actor(i.organization_id, i.connected_by_user_id), i.provider::text
    FROM integrations i
    WHERE i.provider IN ('HUBSPOT', 'PIPEDRIVE', 'ZOHO_CRM')
      AND i.status = 'CONNECTED'
      AND i.owner_user_id IS NULL
      AND i.encrypted_credentials IS NOT NULL
      AND (i.sync_lease_expires_at IS NULL OR i.sync_lease_expires_at < now())
    ORDER BY i.last_sync_attempt_at ASC NULLS FIRST
    LIMIT least(greatest(p_limit, 1), 100)
  $$;

REVOKE ALL ON FUNCTION crm_sync_candidates(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_sync_candidates(integer) TO tracklibute_app;

-- 3. Opportunity Health runs for any connected CRM, not only HubSpot.
CREATE OR REPLACE FUNCTION opportunity_health_candidates(p_limit integer)
  RETURNS TABLE (organization_id uuid, responsibility_id uuid, actor_user_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT r.organization_id, r.id, app_org_system_actor(r.organization_id, i.connected_by_user_id)
    FROM responsibilities r
    JOIN integrations i
      ON i.organization_id = r.organization_id AND i.provider IN ('HUBSPOT', 'PIPEDRIVE', 'ZOHO_CRM')
     AND i.owner_user_id IS NULL AND i.status = 'CONNECTED'
    WHERE r.template_key = 'opportunity_health'
      AND r.status = 'ACTIVE'
      AND NOT EXISTS (
        SELECT 1 FROM responsibility_runs a
         WHERE a.organization_id = r.organization_id AND a.responsibility_id = r.id
           AND a.status IN ('QUEUED', 'RUNNING') AND a.started_at > now() - interval '15 minutes')
    ORDER BY (SELECT max(x.created_at) FROM responsibility_runs x
               WHERE x.organization_id = r.organization_id AND x.responsibility_id = r.id) ASC NULLS FIRST
    LIMIT least(greatest(p_limit, 1), 100)
  $$;
