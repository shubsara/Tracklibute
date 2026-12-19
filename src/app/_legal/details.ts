/**
 * Company details shown on the home, privacy and terms pages. Fill the three
 * TODO values before these pages are linked from Google's consent screen.
 */
export const LEGAL = {
  company: "PSG Technologies Pvt. Ltd.",
  // TODO: registered office address.
  registeredAddress: "[Registered address]",
  supportEmail: "boxeavy@gmail.com",
  grievanceOfficer: { name: "Shubham", email: "shubsara@gmail.com" },
  database: "Neon (Postgres, Singapore)",
  // TODO: city whose courts handle disputes.
  courtCity: "[City for courts]",
  // TODO: date the pages go live, for example "1 January 2027".
  effectiveDate: "[Effective date]",
} as const;
