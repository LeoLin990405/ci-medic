-- Per-tenant upload authorization for a content-addressed blob.
-- blob_leases stays one physical row per sha256: the lease and its reclaim
-- deadline. Its tenant_id is the last uploader and authorizes nothing. A tenant
-- may reference a sha in createGoal only when it uploaded those bytes itself,
-- and that authorization ends when the physical blob is reclaimed.
-- The application role has no DELETE on any table (C2-PRIV-01), so reclaim is
-- recorded with a flag, the same way blob_leases.reclaimed records it.

SET LOCAL search_path TO public;

CREATE TABLE blob_tenant_uploads (
  tenant_id text NOT NULL DEFAULT 'default',
  sha256 text NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reclaimed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, sha256)
);

-- An existing unreclaimed lease was written by the tenant it names.
INSERT INTO blob_tenant_uploads (tenant_id, sha256)
SELECT tenant_id, sha256 FROM blob_leases WHERE reclaimed = false
ON CONFLICT (tenant_id, sha256) DO NOTHING;

REVOKE ALL ON TABLE blob_tenant_uploads FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE blob_tenant_uploads TO cimedic_app;
