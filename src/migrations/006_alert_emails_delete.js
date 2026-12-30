export default String.raw`
-- An email that is still waiting is deleted when its address is taken off the hotel's list.
GRANT DELETE ON alert_emails TO itops_tenant;
`;
