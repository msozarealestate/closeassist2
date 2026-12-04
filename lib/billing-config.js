// CloseAssist billing configuration: credit packs and credit math.
//
// All credit amounts are handled in integer TENTHS of a credit
// (1 credit = 10 tenths) so half-credit prices — character sheets at
// 0.5 credit — never hit floating-point drift. Prices were decided by
// the owner on 2026-12-04: 1 credit = $1 at base rate, a uniform ~10x
// markup over real generation cost, packs grant bonus credits.

export const TENTHS_PER_CREDIT = 10;

export const PACKS = [
  { id: "p20", priceUsd: 20, credits: 20 },
  { id: "p40", priceUsd: 40, credits: 46 },
  { id: "p75", priceUsd: 75, credits: 94 },
  { id: "p150", priceUsd: 150, credits: 200 },
];

export function packById(id) {
  return PACKS.find((p) => p.id === id) || null;
}

export function creditsToTenths(credits) {
  return Math.round(Number(credits) * TENTHS_PER_CREDIT);
}

export function tenthsToCredits(tenths) {
  return Number(tenths) / TENTHS_PER_CREDIT;
}

// Character Studio: the first sheet per account is free; every sheet
// after that costs 0.5 credit (5 tenths). See character-studio-spec.md.
export const SHEET_DEBIT_TENTHS = 5;

export function packBonusPercent(pack) {
  if (!pack || !pack.priceUsd) return 0;
  return Math.round(((pack.credits - pack.priceUsd) / pack.priceUsd) * 100);
}
