export default String.raw`
-- Networks that a collector watches, and every device it found in them, told by its MAC address.
-- What is found in the first day of a network is its starting point (baseline), so that PCs that were off get a chance.
-- Anything that appears later is unknown until someone approves it for the hotel.
CREATE TABLE watched_networks (
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  cidr cidr NOT NULL,
  name text NOT NULL,
  found int NOT NULL,                   -- devices in the latest look
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_report_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, cidr),
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id)
);
CREATE TABLE network_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  mac text NOT NULL,                    -- written like devices.mac
  ip inet NOT NULL,
  name text NOT NULL DEFAULT '',        -- from the hotel's DNS server
  baseline boolean NOT NULL,
  approved_by text,
  approved_at timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (branch_id, mac),
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON watched_networks, network_devices TO itops_tenant;
ALTER TABLE watched_networks ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON watched_networks TO itops_tenant USING (org_id = app_org() AND app_branch_ok(branch_id));
ALTER TABLE network_devices ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON network_devices TO itops_tenant USING (org_id = app_org() AND app_branch_ok(branch_id));
`;
