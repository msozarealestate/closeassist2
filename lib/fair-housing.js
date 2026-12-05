// Fair-housing language check for listing marketing (EN + ES).
// Flags wording that describes or targets people instead of the property:
// protected classes under the federal Fair Housing Act (race, color,
// religion, sex, disability, familial status, national origin), Illinois
// additions (age, marital status, etc.), and common steering phrases.
// It's a safety net, not legal advice: the agent reviews every flag.
//
// severity "block": wording about protected classes. AI copy with these is
//                   rejected; agent edits are flagged inline.
// severity "caution": steering-prone or unverifiable wording worth a second look.

const R = (src) => new RegExp(src, "giu");

export const FAIR_HOUSING_RULES = [
  // familial status
  { id: "familial", severity: "block", re: R("\\b(perfect|ideal|great|made|wonderful)\\s+(for|para)\\s+(a\\s+)?(young\\s+)?(famil(y|ies)|kids|children|couples?|newlyweds)\\b"), en: "Describes who should live here (familial status). Describe the home instead, e.g. “3 bedrooms and a fenced yard.”", es: "Describe quién debería vivir aquí (estado familiar). Describe la casa, p. ej. “3 recámaras y patio cercado”." },
  { id: "familial", severity: "block", re: R("\\b(family[- ]friendly|kid[- ]friendly|child[- ]friendly|no\\s+(kids|children)|adults?\\s+only|empty[- ]nesters?|bachelor\\s+pad|starter\\s+family)\\b"), en: "Targets or excludes households by familial status.", es: "Dirige o excluye hogares por estado familiar." },
  { id: "familial", severity: "block", re: R("\\b(perfect[oa]s?|ideal(es)?|excelente)\\s+para\\s+(la\\s+|una\\s+|las\\s+)?(familias?|niños|parejas(\\s+jóvenes)?|recién\\s+casados)\\b"), en: "Describes who should live here (familial status).", es: "Describe quién debería vivir aquí (estado familiar)." },
  { id: "familial", severity: "block", re: R("\\b(sin\\s+niños|solo\\s+(para\\s+)?adultos|nido\\s+vacío)\\b"), en: "Targets or excludes households by familial status.", es: "Dirige o excluye hogares por estado familiar." },
  // age / marital status (Illinois Human Rights Act)
  { id: "age", severity: "block", re: R("\\b(perfect|ideal|great)\\s+for\\s+(retirees|seniors|young\\s+professionals|singles|single\\s+(men|women|man|woman|person))\\b"), en: "Targets buyers by age, sex, or marital status.", es: "Dirige a compradores por edad, sexo o estado civil." },
  { id: "age", severity: "block", re: R("\\b(ideal|perfect[oa])\\s+para\\s+(jubilados|personas\\s+mayores|jóvenes\\s+profesionales|solteros?|solteras?)\\b"), en: "Targets buyers by age, sex, or marital status.", es: "Dirige a compradores por edad, sexo o estado civil." },
  // religion
  { id: "religion", severity: "block", re: R("\\b(near|close\\s+to|walk(ing)?\\s+(distance\\s+)?to|steps\\s+(from|to))\\s+(the\\s+|a\\s+)?(church|churches|synagogue|temple|mosque|parish)\\b"), en: "References a place of worship as a selling point (religion). Leave it out.", es: "Menciona un lugar de culto como atractivo (religión). Omítelo." },
  { id: "religion", severity: "block", re: R("\\b(christian|catholic|jewish|muslim|hindu|cristian[oa]|católic[oa]|judí[oa]|musulm[aá]n[a]?)\\s+(home|neighbou?rhood|community|area|family|families|comunidad|vecindario|barrio|zona|familia)\\b"), en: "Describes people or an area by religion.", es: "Describe personas o una zona por religión." },
  { id: "religion", severity: "block", re: R("\\bcerca\\s+de\\s+(la\\s+|una\\s+)?(iglesia|sinagoga|mezquita|templo|parroquia)\\b"), en: "References a place of worship as a selling point (religion).", es: "Menciona un lugar de culto como atractivo (religión)." },
  // race / color / national origin
  { id: "national_origin", severity: "block", re: R("\\b(integrated|segregated|ethnic|white|black|hispanic|latino|asian|immigrant|english[- ]speaking|integrad[oa]|étnic[oa]|blanc[oa]|negr[oa]|hispan[oa]|asiátic[oa]|inmigrantes?)\\s+(neighbou?rhood|community|area|families|residents|vecindario|barrio|comunidad|zona|familias|residentes)\\b"), en: "Describes an area or people by race, color, or national origin.", es: "Describe una zona o personas por raza, color u origen nacional." },
  // sex
  { id: "sex", severity: "block", re: R("\\b(man\\s+cave|she\\s+shed|perfect\\s+for\\s+(a\\s+)?(man|woman|men|women|guys?|ladies))\\b"), en: "Gendered wording; describe the space (e.g. “bonus room”, “garden shed”).", es: "Lenguaje con género; describe el espacio." },
  // disability
  { id: "disability", severity: "block", re: R("\\b(no\\s+wheelchairs?|able[- ]bodied|not\\s+suitable\\s+for\\s+(the\\s+)?(handicapped|disabled)|handicapped|mentally\\s+ill|no\\s+apto\\s+para\\s+(discapacitados|personas\\s+con\\s+discapacidad)|minusválid[oa]s?)\\b"), en: "Excludes or labels people with disabilities. Describe features instead (e.g. “no-step entry”).", es: "Excluye o etiqueta a personas con discapacidad. Describe características (p. ej. “entrada sin escalones”)." },
  // steering
  { id: "steering", severity: "caution", re: R("\\b(exclusive|prestigious|elite|private|desirable|traditional|up-and-coming|safe|low[- ]crime|crime[- ]free|quiet|good|better)\\s+(neighbou?rhood|community|area|enclave|street)\\b"), en: "Can read as steering (who “belongs” in an area). Describe the home and verifiable facts instead.", es: "Puede interpretarse como direccionamiento (quién “pertenece” a una zona). Describe la casa y hechos verificables." },
  { id: "steering", severity: "caution", re: R("\\b(vecindario|barrio|zona|comunidad|colonia)\\s+(exclusiv[oa]|prestigios[oa]|elite|privad[oa]|segur[oa]|tranquil[oa]|deseable|tradicional)\\b"), en: "Can read as steering. Describe the home and verifiable facts instead.", es: "Puede interpretarse como direccionamiento. Describe la casa y hechos verificables." },
  { id: "schools", severity: "caution", re: R("\\b(top[- ]rated|great|excellent|best|good|award[- ]winning|blue[- ]ribbon)\\s+schools?(\\s+district)?\\b|\\b(buen[oa]s|excelentes|mejores)\\s+escuelas\\b"), en: "School-quality claims can steer buyers and must be verifiable. Prefer naming the district and letting buyers check ratings.", es: "Las afirmaciones sobre escuelas pueden direccionar y deben verificarse. Mejor nombra el distrito." },
];

// -> [{ id, severity, match, index, message: {en, es} }]
export function checkFairHousing(text) {
  const s = String(text || "");
  const out = [];
  const seen = new Set();
  for (const rule of FAIR_HOUSING_RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(s))) {
      const key = `${m.index}:${m[0].toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ kind: "fair_housing", id: rule.id, severity: rule.severity, match: m[0], index: m.index, message: { en: rule.en, es: rule.es } });
      }
      if (m[0].length === 0) rule.re.lastIndex++;
    }
  }
  return out.sort((a, b) => a.index - b.index);
}
