export default String.raw`
-- When a collector first could not reach the device, so a hotel can choose how long to wait before that is an alert.
ALTER TABLE devices ADD COLUMN unreachable_since timestamptz;
`;
