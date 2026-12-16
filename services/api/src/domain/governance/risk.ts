/**
 * Risk tiering (FR-GOV-04, UC-G03) and regulatory classification (FR-INTK-12).
 * Pure functions: questionnaire answers -> signals -> score -> tier 1 (critical) .. 4 (minimal).
 */
export interface RiskSignals {
  dataSensitivity: 0 | 1 | 2 | 3;     // public, internal, confidential/personal, special category
  autonomy: number;                   // 0..4
  externalActions: boolean;           // acts outside the organisation (emails, payments, customer records)
  userPopulation: 'team' | 'enterprise' | 'external';
  regulatedDomain: string | null;     // Annex III style domain if any
  prohibitedPractice: string | null;
  interactsWithPeople: boolean;
  generatesContent: boolean;
  region: string[];
  /** US states (two-letter codes) where the agent's users or affected consumers are. */
  usStates: string[];
  /** Consequential-decision domain under US state ADMT laws (Colorado SB 26-189, California CCPA ADMT rules). */
  consequentialDomain: string | null;
}

export const HIGH_RISK_DOMAINS = ['biometrics', 'critical_infrastructure', 'education', 'employment', 'essential_services', 'credit', 'insurance_pricing', 'law_enforcement', 'migration', 'justice', 'democratic_processes'];
/** Consequential-decision domains under US state automated decision-making laws. */
export const US_CONSEQUENTIAL_DOMAINS = ['education', 'employment', 'housing', 'credit', 'insurance_pricing', 'healthcare', 'essential_services'];
/** States with an AI framework pack in the control library. */
export const US_STATE_PACKS = ['CA', 'CO'];
export const PROHIBITED = ['social_scoring', 'manipulation', 'exploiting_vulnerabilities', 'workplace_emotion_recognition', 'untargeted_face_scraping', 'predictive_policing_individuals'];

export function signalsFromAnswers(a: Record<string, any> = {}): RiskSignals {
  const classes: string[] = Array.isArray(a?.data_classes) ? a.data_classes : [];
  const has = (re: RegExp) => classes.some((c) => re.test(String(c).toLowerCase()));
  const dataSensitivity: RiskSignals['dataSensitivity'] =
    has(/special|health|biometric|criminal|child/) ? 3 :
    has(/personal|confidential|client|financial|restricted/) ? 2 :
    has(/internal/) ? 1 : 0;
  const rawAutonomy = Number(a?.autonomy_level ?? 0);
  const autonomy = Number.isFinite(rawAutonomy) ? Math.max(0, Math.min(4, rawAutonomy)) : 0;
  return {
    dataSensitivity,
    autonomy,
    externalActions: !!a?.external_actions,
    userPopulation: (['team', 'enterprise', 'external'].includes(a?.user_population) ? a.user_population : 'enterprise'),
    regulatedDomain: HIGH_RISK_DOMAINS.includes(a?.regulated_domain) ? a.regulated_domain : null,
    prohibitedPractice: PROHIBITED.includes(a?.prohibited_practice) ? a.prohibited_practice : null,
    interactsWithPeople: a?.interacts_with_people !== false,
    generatesContent: !!a?.generates_content,
    region: Array.isArray(a?.regions) ? a.regions : [],
    usStates: usStatesFrom(a),
    consequentialDomain: US_CONSEQUENTIAL_DOMAINS.includes(a?.regulated_domain) ? a.regulated_domain : null
  };
}

const STATE_NAMES: Record<string, string> = { california: 'CA', colorado: 'CO' };
function usStatesFrom(a: Record<string, any>): string[] {
  const raw: unknown[] = Array.isArray(a?.us_states) ? a.us_states : typeof a?.us_states === 'string' ? [a.us_states] : [];
  const out = new Set<string>();
  for (const v of raw) {
    const k = String(v).trim();
    const code = STATE_NAMES[k.toLowerCase()] ?? k.toUpperCase().replace(/^US-/, '');
    if (/^[A-Z]{2}$/.test(code)) out.add(code);
  }
  return [...out].sort();
}

export function riskScore(s: RiskSignals): number {
  return s.dataSensitivity * 1.5 + s.autonomy * 1.25 + (s.externalActions ? 2 : 0)
    + (s.userPopulation === 'external' ? 2 : s.userPopulation === 'enterprise' ? 1 : 0)
    + (s.regulatedDomain ? 3 : 0);
}

export function tierFor(s: RiskSignals): 1 | 2 | 3 | 4 {
  const score = riskScore(s);
  if (s.prohibitedPractice || s.regulatedDomain || s.autonomy >= 4 || score >= 9) return 1;
  if (score >= 6 || s.autonomy >= 3 || (s.externalActions && s.dataSensitivity >= 2)) return 2;
  if (score >= 3) return 3;
  return 4;
}

export type EuClass = 'prohibited' | 'high' | 'limited' | 'minimal';
export function euAiActClass(s: RiskSignals): EuClass {
  if (s.prohibitedPractice) return 'prohibited';
  if (s.regulatedDomain) return 'high';
  if (s.interactsWithPeople || s.generatesContent) return 'limited';
  return 'minimal';
}

export interface Classification {
  eu_ai_act: EuClass;
  eu_ai_act_label: string;
  nist_ai_rmf: string[];
  iso_42001: string[];
  sector_rules: string[];
  /** US states in scope; drives the Colorado and California framework packs. */
  us_states: string[];
  /** The agent materially influences a consequential decision about a consumer (US state ADMT laws). */
  consequential_decision: boolean;
  consequential_domain: string | null;
  interacts_with_people: boolean;
  generates_content: boolean;
  us_state_rules: string[];
  tier: 1 | 2 | 3 | 4;
  score: number;
}

export function classify(s: RiskSignals, sector?: string): Classification {
  const eu = euAiActClass(s);
  const tier = tierFor(s);
  const labels: Record<EuClass, string> = {
    prohibited: 'EU AI Act: prohibited practice', high: 'EU AI Act: high risk', limited: 'EU AI Act: limited risk', minimal: 'Minimal risk'
  };
  const sectors: string[] = [];
  if (sector === 'banking' || s.regulatedDomain === 'credit') sectors.push('Model risk management guidance (banking)');
  if (s.regulatedDomain === 'insurance_pricing') sectors.push('Insurance pricing fairness rules');
  if (s.dataSensitivity >= 2) sectors.push('GDPR data protection impact assessment');
  const consequential = !!s.consequentialDomain;
  const states = new Set(s.usStates);
  const usRules: string[] = [];
  if (states.has('CO') && consequential) usRules.push('Colorado ADMT law (SB 26-189): consequential decisions');
  if (states.has('CA')) {
    if (consequential) usRules.push('California CCPA ADMT regulations: significant decisions');
    if (s.consequentialDomain === 'employment') usRules.push('California FEHA automated-decision system rules (employment)');
    if (s.interactsWithPeople) usRules.push('California chatbot disclosure rules');
    if (s.generatesContent && s.userPopulation === 'external') usRules.push('California AI Transparency Act (generative AI disclosures)');
  }
  return {
    eu_ai_act: eu, eu_ai_act_label: labels[eu], tier, score: Math.round(riskScore(s) * 100) / 100,
    nist_ai_rmf: ['GOVERN 1.6', 'MAP 1.1', 'MEASURE 2.1', 'MANAGE 4.1', ...(tier <= 2 ? ['MEASURE 2.7', 'MANAGE 2.4'] : [])],
    iso_42001: ['A.5.2', 'A.6.1.2', 'A.6.2.6', 'A.6.2.8', ...(tier <= 2 ? ['A.9.2'] : [])],
    sector_rules: sectors,
    us_states: s.usStates, consequential_decision: consequential, consequential_domain: s.consequentialDomain,
    interacts_with_people: s.interactsWithPeople, generates_content: s.generatesContent, us_state_rules: usRules
  };
}
