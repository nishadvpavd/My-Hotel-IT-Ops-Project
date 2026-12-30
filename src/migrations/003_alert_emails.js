export default String.raw`
-- What each hotel chose on the Alert settings page. A branch without a row uses the standard rules and gets no email.
CREATE TABLE alert_settings (
  branch_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  email_on boolean NOT NULL DEFAULT false,
  recipients text[] NOT NULL DEFAULT '{}',
  rules jsonb NOT NULL DEFAULT '{}',    -- only what differs from RULES in src/alerts.js
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id)
);

-- High alerts that were emailed and have not been over for long. This is what stops a second email about the same problem.
CREATE TABLE emailed_alerts (
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  subject_id uuid NOT NULL,             -- the device, or the branch for an alert about all of it
  key text NOT NULL,
  first_at timestamptz NOT NULL DEFAULT now(),
  cleared_at timestamptz,
  PRIMARY KEY (branch_id, subject_id, key),
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id)
);

-- One row per email and address, waiting or done.
CREATE TABLE alert_emails (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('alert','test')),
  recipient text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','sent','failed','sample')),
  attempts int NOT NULL DEFAULT 0,
  next_try_at timestamptz NOT NULL DEFAULT now(),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  FOREIGN KEY (org_id, branch_id) REFERENCES branches (org_id, id)
);
CREATE INDEX alert_emails_waiting ON alert_emails (next_try_at) WHERE status = 'waiting';
CREATE INDEX alert_emails_branch ON alert_emails (branch_id, id DESC);

GRANT SELECT, INSERT, UPDATE ON alert_settings TO itops_tenant;
GRANT SELECT, INSERT, UPDATE, DELETE ON emailed_alerts TO itops_tenant;
GRANT SELECT, INSERT, DELETE ON alert_emails TO itops_tenant;
ALTER TABLE alert_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON alert_settings TO itops_tenant USING (org_id = app_org() AND app_branch_ok(branch_id));
ALTER TABLE emailed_alerts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON emailed_alerts TO itops_tenant USING (org_id = app_org() AND app_branch_ok(branch_id));
ALTER TABLE alert_emails ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON alert_emails TO itops_tenant USING (org_id = app_org() AND app_branch_ok(branch_id));
`;
