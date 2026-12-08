// Agents who have a public listing search page at /homes/<slug>.
// Each page is the IDX display of ONE MLS Grid / MRED participant's office
// (MLS Grid IDX Rules 6 and 13): the brokerage name is shown on every page,
// more prominently than CloseAssist. `account` is the CRM account that new
// leads are assigned to ("owner" = Miguel / the broker's inbox).
//
// Contact details here are shown to the public (IDX Rule 22 needs the
// participant's email or phone next to every listing). Confirm before launch:
//   - phone: (773) 954-4604, confirmed by Miguel 2026-12-08
//   - dmcaEmail: the DMCA designated-agent address (IDX Rule 30)
//   - postalAddress: the brokerage's postal address. CAN-SPAM requires it in
//     listing alert emails; until it's set, alerts stay in dry-run.
export const IDX_AGENTS = Object.freeze({
  "miguel-soza": Object.freeze({
    slug: "miguel-soza",
    name: "Miguel Soza",
    brokerage: "Smart Home Realty",
    email: "msozarealestate@gmail.com",
    phone: "(773) 954-4604",
    dmcaEmail: "msozarealestate@gmail.com",
    // Brokerage mailing address, as published in privacy.html.
    postalAddress: "121 E Commercial St, Suite B, Wood Dale, IL 60191",
    account: "owner",
    lang: "en",
  }),
});

export function idxAgent(slug, agents = IDX_AGENTS) {
  const s = String(slug || "").trim().toLowerCase();
  if (!/^[a-z0-9-]{2,60}$/.test(s)) return null;
  return Object.prototype.hasOwnProperty.call(agents, s) ? agents[s] : null;
}
