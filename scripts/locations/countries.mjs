// How many places each country gets in the pool. Matches pick a country first, in proportion
// to these numbers, so they also set how often each country comes up.
// Only countries with official Google Street View car coverage are listed. A country listed
// here without coverage just ends up with no places.
export const TARGETS = {
  // Europe
  GB: 1000, IE: 300, FR: 1100, DE: 900, ES: 900, IT: 900, PT: 350, NL: 250, BE: 200, LU: 40,
  CH: 250, AT: 250, DK: 200, NO: 600, SE: 600, FI: 500, IS: 150, FO: 30, EE: 120, LV: 120,
  LT: 150, PL: 700, CZ: 300, SK: 200, HU: 250, SI: 100, HR: 200, RS: 200, ME: 60, AL: 100,
  MK: 80, GR: 400, BG: 250, RO: 450, UA: 400, MT: 30, AD: 15, MC: 10, SM: 10, LI: 10,
  GI: 10, IM: 30, JE: 20, GG: 15, RU: 1200, TR: 600,
  // Asia
  JP: 1100, KR: 350, TW: 250, HK: 60, MO: 15, SG: 60, MY: 300, TH: 500, KH: 150, LA: 100,
  ID: 700, PH: 400, IN: 800, BD: 150, LK: 150, BT: 40, MN: 200, KZ: 350, KG: 100, IL: 150,
  PS: 40, JO: 100, AE: 100, QA: 40, OM: 100, LB: 50,
  // Africa
  ZA: 700, BW: 150, LS: 50, SZ: 40, KE: 250, UG: 150, RW: 60, GH: 150, NG: 200, SN: 120,
  TN: 120, MG: 60,
  // North America and the Caribbean
  US: 2200, CA: 900, MX: 800, GT: 120, CR: 100, PA: 80, DO: 100, PR: 60, GL: 40, VI: 15, CW: 20,
  // South America
  BR: 1300, AR: 700, CL: 500, CO: 400, EC: 200, PE: 350, BO: 150, UY: 150,
  // Oceania
  AU: 1000, NZ: 400, GU: 20, MP: 10, AS: 10,
};

/** Natural Earth's short names, made friendlier where needed. */
export const NAMES = {
  US: 'United States',
  DO: 'Dominican Republic',
  SZ: 'Eswatini',
  MP: 'Northern Mariana Islands',
  VI: 'US Virgin Islands',
  FO: 'Faroe Islands',
  TR: 'Türkiye',
  MK: 'North Macedonia',
  CZ: 'Czechia',
  AS: 'American Samoa',
  PS: 'Palestine',
};
