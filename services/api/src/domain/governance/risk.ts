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
}

export const HIGH_RISK_DOMAINS = ['biometrics', 'critical_infrastructure', 'education', 'employment', 'essential_services', 'credit', 'insurance_pricing', 'law_enforcement', 'migration', 'justice', 'democratic_processes'];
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
    region: Array.isArray(a?.regions) ? a.regions : []
  };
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
  return {
    eu_ai_act: eu, eu_ai_act_label: labels[eu], tier, score: Math.round(riskScore(s) * 100) / 100,
    nist_ai_rmf: ['GOVERN 1.6', 'MAP 1.1', 'MEASURE 2.1', 'MANAGE 4.1', ...(tier <= 2 ? ['MEASURE 2.7', 'MANAGE 2.4'] : [])],
    iso_42001: ['A.5.2', 'A.6.1.2', 'A.6.2.6', 'A.6.2.8', ...(tier <= 2 ? ['A.9.2'] : [])],
    sector_rules: sectors
  };
}
