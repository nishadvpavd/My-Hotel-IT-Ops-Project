export default String.raw`
-- Failed sign-ins per client address. Kept here because the online service has no shared memory between requests.
CREATE TABLE sign_in_failures (
  address text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sign_in_failures_address ON sign_in_failures (address, at);
`;
