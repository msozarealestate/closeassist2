// SAMPLE DATA – not real listings. Invented, round-numbered properties in a
// made-up town so the CMA and presentations can be demoed before the MRED
// feed is connected. Every record carries source:"sample" and the UI shows a
// banner whenever any sample record is on screen. Never present as real.

export const SAMPLE_LABEL = { en: "SAMPLE DATA – not real listings", es: "DATOS DE MUESTRA – no son propiedades reales" };

export const SAMPLE_SUBJECT = {
  address: "100 Sample Street, Exampleton, IL (sample)",
  sqft: 1800, beds: 3, baths: 2, garage: 2, yearBuilt: 1995, lotSqft: 9000,
};

const C = (id, address, status, price, sqft, beds, baths, garage, yearBuilt, lotSqft, dom, closeDate, listPrice) => ({
  id: `sample-${id}`, source: "sample", address: `${address}, Exampleton, IL (sample)`, status,
  ...(status === "sold" ? { closePrice: price, listPrice: listPrice ?? price } : { listPrice: price }),
  sqft, beds, baths, garage, yearBuilt, lotSqft, dom, closeDate: closeDate || null,
});

export const SAMPLE_COMPS = [
  C(1, "12 Demo Court", "sold", 300000, 1750, 3, 2, 2, 1993, 8500, 21, "2026-10-15", 305000),
  C(2, "48 Placeholder Lane", "sold", 315000, 1900, 3, 2.5, 2, 1998, 9500, 14, "2026-09-30", 310000),
  C(3, "7 Mockingbird Way", "sold", 289000, 1650, 3, 2, 1, 1988, 8000, 35, "2026-11-02", 299000),
  C(4, "230 Testwood Drive", "sold", 325000, 2000, 4, 2.5, 2, 2001, 10000, 9, "2026-08-20", 319000),
  C(5, "5 Example Circle", "sold", 297000, 1800, 3, 1.5, 2, 1990, 9000, 28, "2026-10-28", 300000),
  C(6, "19 Sampler Road", "active", 319000, 1850, 3, 2, 2, 1996, 9200, 12),
  C(7, "61 Template Avenue", "active", 335000, 1950, 4, 2, 2, 1999, 9800, 40),
  C(8, "3 Draft Place", "pending", 309000, 1780, 3, 2, 2, 1994, 8800, 18),
  C(9, "88 Specimen Street", "expired", 345000, 1820, 3, 2, 2, 1992, 9100, 97),
];

