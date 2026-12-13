-- Pipedrive and Zoho CRM join HubSpot as read-only CRM providers.
-- ALTER TYPE ... ADD VALUE must commit before the new values are used, so
-- everything that refers to them lives in the next migration.
ALTER TYPE "integration_provider" ADD VALUE IF NOT EXISTS 'PIPEDRIVE';
ALTER TYPE "integration_provider" ADD VALUE IF NOT EXISTS 'ZOHO_CRM';
