export default String.raw`
-- Organisation > branch > user. A standalone hotel is an organisation with one branch.
CREATE TABLE organisations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{1,29}$'),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('chain','standalone')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (code)
);

CREATE TABLE branches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{0,19}$'),
  name text NOT NULL,
  city text NOT NULL DEFAULT '',
  country text NOT NULL DEFAULT '',
  currency text NOT NULL DEFAULT 'KWD' CHECK (currency ~ '^[A-Z]{3}$'),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, code),
  UNIQUE (org_id, id)
);

-- org_id is null only for the platform administrator, who manages organisations and sees no hotel records.
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organisations(id),
  username text NOT NULL,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('platform_admin','org_admin','manager','technician','viewer')),
  all_branches boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  must_change_password boolean NOT NULL DEFAULT true,
  failed_logins int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((role = 'platform_admin') = (org_id IS NULL)),
  CHECK (role <> 'org_admin' OR all_branches),
  UNIQUE (org_id, id)
);
CREATE UNIQUE INDEX users_org_username ON users (org_id, lower(username)) WHERE org_id IS NOT NULL;
CREATE UNIQUE INDEX users_platform_username ON users (lower(username)) WHERE org_id IS NULL;

CREATE TABLE user_branches (
  org_id uuid NOT NULL,
  user_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  PRIMARY KEY (user_id, branch_id),
  FOREIGN KEY (org_id, user_id) REFERENCES users (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id) ON DELETE CASCADE
);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  legacy_id text,                       -- id in the offline console, so an import can be repeated safely
  type text NOT NULL CHECK (type IN ('Hardware','Software','Licence','Virtual')),
  name text NOT NULL,
  category text NOT NULL DEFAULT '',
  subcategory text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'Active',
  asset_tag text NOT NULL DEFAULT '',
  serial text NOT NULL DEFAULT '',
  manufacturer text NOT NULL DEFAULT '',
  model text NOT NULL DEFAULT '',
  department text NOT NULL DEFAULT '',
  location text NOT NULL DEFAULT '',
  floor text NOT NULL DEFAULT '',
  assigned_to text NOT NULL DEFAULT '',
  ip inet,
  vendor text NOT NULL DEFAULT '',
  app_version text NOT NULL DEFAULT '',
  po_number text NOT NULL DEFAULT '',
  qty int NOT NULL DEFAULT 1 CHECK (qty >= 1),
  cost numeric(14,3),
  purchase_date date,
  warranty_end date,
  eos_date date,
  notes text NOT NULL DEFAULT '',
  details jsonb NOT NULL DEFAULT '{}',  -- the less common console fields, under their console names
  version int NOT NULL DEFAULT 1,       -- goes up on every save, so two people cannot overwrite each other
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id),
  UNIQUE (branch_id, id)
);
CREATE UNIQUE INDEX assets_legacy ON assets (branch_id, legacy_id) WHERE legacy_id IS NOT NULL;
CREATE INDEX assets_list ON assets (org_id, branch_id, type, name);
CREATE INDEX assets_serial ON assets (branch_id, lower(serial)) WHERE serial <> '';

CREATE TABLE vlans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  legacy_id text,
  vid int NOT NULL CHECK (vid BETWEEN 1 AND 4094),
  name text NOT NULL,
  subnet cidr,
  notes text NOT NULL DEFAULT '',
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id)
);
CREATE UNIQUE INDEX vlans_legacy ON vlans (branch_id, legacy_id) WHERE legacy_id IS NOT NULL;
CREATE INDEX vlans_list ON vlans (org_id, branch_id, vid);

-- One key per agent installation or collector. Only a hash is stored; the key is shown once.
CREATE TABLE agent_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  name text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  key_hint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id)
);
CREATE INDEX agent_keys_branch ON agent_keys (org_id, branch_id);

-- A monitored device: what an agent or collector last said about it. It may be matched to an asset.
CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  uid text NOT NULL,                    -- stable id chosen by the agent or collector
  asset_id uuid,
  source text NOT NULL CHECK (source IN ('agent','collector')),
  kind text NOT NULL,
  hostname text,
  ip inet,
  mac text,
  serial text,
  manufacturer text,
  model text,
  os text,
  inventory jsonb NOT NULL DEFAULT '{}',
  readings jsonb NOT NULL DEFAULT '{}', -- latest disk, memory, processor and toner readings
  reachable boolean NOT NULL DEFAULT true,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_report_at timestamptz NOT NULL DEFAULT now(),
  last_reachable_at timestamptz,
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id),
  FOREIGN KEY (branch_id, asset_id) REFERENCES assets (branch_id, id) ON DELETE SET NULL (asset_id),
  UNIQUE (branch_id, uid)
);
CREATE INDEX devices_org ON devices (org_id, branch_id);

CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organisations(id),
  branch_id uuid,
  user_id uuid,
  user_name text NOT NULL,
  action text NOT NULL,
  record text NOT NULL DEFAULT '',
  detail jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_org ON audit_log (org_id, id DESC);

-- Data separation. Every hotel request runs as itops_tenant, which owns nothing, so PostgreSQL itself
-- limits it to one organisation, and to the user's own branches, even if a query forgets a filter.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'itops_tenant') THEN
    CREATE ROLE itops_tenant NOLOGIN;
  END IF;
END $$;
GRANT itops_tenant TO CURRENT_USER;
GRANT USAGE ON SCHEMA public TO itops_tenant;
GRANT SELECT ON organisations TO itops_tenant;
GRANT SELECT, INSERT, UPDATE ON branches, users, agent_keys TO itops_tenant;
GRANT SELECT, INSERT, DELETE ON user_branches TO itops_tenant;
GRANT SELECT, INSERT, UPDATE, DELETE ON assets, vlans, devices TO itops_tenant;
GRANT SELECT, INSERT ON audit_log TO itops_tenant;

CREATE FUNCTION app_org() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('app.org_id', true), '')::uuid $$;
CREATE FUNCTION app_branch_ok(b uuid) RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT CASE current_setting('app.branch_ids', true)
       WHEN '*' THEN true
       ELSE coalesce(b::text = ANY (string_to_array(current_setting('app.branch_ids', true), ',')), false) END $$;

ALTER TABLE organisations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON organisations TO itops_tenant USING (id = app_org());
ALTER TABLE branches ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON branches TO itops_tenant USING (org_id = app_org() AND app_branch_ok(id));
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON users TO itops_tenant USING (org_id = app_org());
ALTER TABLE user_branches ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON user_branches TO itops_tenant USING (org_id = app_org());
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON audit_log TO itops_tenant USING (org_id = app_org());
ALTER TABLE assets ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON assets TO itops_tenant USING (org_id = app_org() AND app_branch_ok(branch_id));
ALTER TABLE vlans ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON vlans TO itops_tenant USING (org_id = app_org() AND app_branch_ok(branch_id));
ALTER TABLE agent_keys ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON agent_keys TO itops_tenant USING (org_id = app_org() AND app_branch_ok(branch_id));
ALTER TABLE devices ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON devices TO itops_tenant USING (org_id = app_org() AND app_branch_ok(branch_id));
`;
