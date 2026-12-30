export default String.raw`
-- Programs and services on each computer. What the first list of a computer holds is its starting point (baseline).
-- Anything that appears later is new until someone approves it for the hotel.
CREATE TABLE device_software (
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('program','service')),
  key text NOT NULL,                    -- name and maker, or name and file for a service, without version numbers
  name text NOT NULL,
  version text NOT NULL DEFAULT '',
  origin text NOT NULL DEFAULT '',      -- maker of a program, file of a service
  baseline boolean NOT NULL,
  present boolean NOT NULL DEFAULT true,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, kind, key),
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id)
);
CREATE INDEX device_software_new ON device_software (branch_id, kind, key) WHERE present AND NOT baseline;
ALTER TABLE devices ADD COLUMN listed text[] NOT NULL DEFAULT '{}'; -- the kinds this computer has sent a list of

CREATE TABLE approved_software (
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('program','service')),
  key text NOT NULL,
  name text NOT NULL,
  origin text NOT NULL DEFAULT '',
  approved_by text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, kind, key),
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON device_software, approved_software TO itops_tenant;
ALTER TABLE device_software ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON device_software TO itops_tenant USING (org_id = app_org() AND app_branch_ok(branch_id));
ALTER TABLE approved_software ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON approved_software TO itops_tenant USING (org_id = app_org() AND app_branch_ok(branch_id));
`;
