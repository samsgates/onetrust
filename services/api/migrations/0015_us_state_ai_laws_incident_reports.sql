-- US state AI law framework packs (Colorado, California) and anonymous AI incident reporting.
--
-- Colorado: SB 26-189 replaced the Colorado AI Act (SB 24-205). It covers automated decision-making
-- technology (ADMT) that materially influences consequential decisions made on or after 2027-01-01.
-- California: CCPA ADMT regulations, FEHA automated-decision system rules, SB 947, the bot disclosure
-- law, AB 1609, the AI Transparency Act (SB 942) and SB 53.
-- Controls apply when the agent's classification lists the state in us_states (intake question
-- "Which US states ...") and, for ADMT rules, a consequential-decision domain.

ALTER TABLE control DROP CONSTRAINT control_framework_check;
ALTER TABLE control ADD CONSTRAINT control_framework_check
  CHECK (framework IN ('EU_AI_ACT','NIST_AI_RMF','ISO_42001','ISO_23894','COLORADO_ADMT','CALIFORNIA_AI'));

ALTER TABLE control_mapping DROP CONSTRAINT control_mapping_evidence_type_check;
ALTER TABLE control_mapping ADD CONSTRAINT control_mapping_evidence_type_check
  CHECK (evidence_type IN ('risk_assessment','owner','telemetry','policy','approval_policy','hitl',
                           'evaluation','guardrail','findings','change','contract','profile',
                           'disclosure','audit','recertification','model_card',
                           'decision_explanation','consumer_rights','human_review','incident_reporting'));

INSERT INTO control (control_id,framework,clause,title,description,content_version) VALUES
('co_admt.pre_use_notice','COLORADO_ADMT','Deployer notice','Notice before use in a consequential decision','Clear and conspicuous notice, before use, that automated decision-making technology materially influences a consequential decision, with how to learn more.','2026.2'),
('co_admt.adverse_outcome','COLORADO_ADMT','Adverse outcome','Explanation after an adverse outcome','Within 30 days of an adverse outcome, a plain-language description of the decision and the role the technology played, and how to request more information.','2026.2'),
('co_admt.correction','COLORADO_ADMT','Data correction','Access and correction of personal data','Instructions to request the personal data used and to correct factually incorrect or materially inaccurate data.','2026.2'),
('co_admt.human_review','COLORADO_ADMT','Human review','Human review and reconsideration','Meaningful human review and reconsideration of an adverse decision, to the extent commercially reasonable.','2026.2'),
('co_admt.developer_docs','COLORADO_ADMT','Developer duties','Documentation from the developer','Intended and known harmful uses, training data categories, known limitations, use instructions, and notice of material updates.','2026.2'),
('co_admt.anti_discrimination','COLORADO_ADMT','Anti-discrimination','Algorithmic discrimination safeguards','Bias testing and a channel for discrimination reports; the Colorado Anti-Discrimination Act applies to covered uses.','2026.2'),
('ca_ai.ccpa_admt_notice','CALIFORNIA_AI','CCPA regs 7220','Pre-use notice for ADMT','Notice before using automated decision-making technology for a significant decision, with the purpose and the opt-out and access rights. Compliance from 2027-01-01.','2026.2'),
('ca_ai.ccpa_admt_opt_out','CALIFORNIA_AI','CCPA regs 7221','Opt-out or human appeal','Consumers can opt out of ADMT for a significant decision, or the business offers a human appeal instead.','2026.2'),
('ca_ai.ccpa_admt_access','CALIFORNIA_AI','CCPA regs 7222','Access to ADMT information','On request, explain the purpose, the logic used and the outcome of the decision for the consumer.','2026.2'),
('ca_ai.ccpa_risk_assessment','CALIFORNIA_AI','CCPA regs 7150','Risk assessment','Risk assessment before using ADMT for a significant decision, kept up to date.','2026.2'),
('ca_ai.feha_ads_testing','CALIFORNIA_AI','FEHA ADS rules','Anti-bias testing of employment decision systems','Evidence of anti-bias testing for automated systems used in hiring, promotion and other employment decisions.','2026.2'),
('ca_ai.feha_ads_records','CALIFORNIA_AI','FEHA ADS rules','Four-year record retention','Automated-decision data and records kept for at least four years.','2026.2'),
('ca_ai.sb947_human_review','CALIFORNIA_AI','SB 947','Human corroboration of discipline and termination','An employer does not rely solely on an automated system to discipline or terminate; a human corroborates the decision. From 2027-07-01.','2026.2'),
('ca_ai.bot_disclosure','CALIFORNIA_AI','B&P Code 17941','Bot disclosure','People are told they are talking to a bot where it could mislead them about its artificial identity.','2026.2'),
('ca_ai.human_handoff','CALIFORNIA_AI','AB 1609','Reach a human','Customer service chatbots of large businesses are not presented as human and let customers reach a human agent.','2026.2'),
('ca_ai.genai_transparency','CALIFORNIA_AI','SB 942','Generative AI disclosures','Latent disclosures in generated content and a free detection tool for publicly available generative AI systems.','2026.2'),
('ca_ai.safety_incidents','CALIFORNIA_AI','SB 53','Critical safety incidents and whistleblower channel','Critical safety incidents reported to the Office of Emergency Services within 15 days (24 hours on imminent risk) and an anonymous internal reporting channel. Required of frontier developers; recommended for deployers.','2026.2')
ON CONFLICT (control_id) DO NOTHING;

-- Anonymous AI incident reports. reporter_id is null when the report is anonymous; nothing else
-- that identifies the reporter (IP, user agent, session) is stored. receipt_hash lets the reporter
-- check the status with the receipt code they were shown once.
CREATE TABLE ai_incident_report (
  report_id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id             uuid NOT NULL REFERENCES tenant(tenant_id),
  seq                   integer NOT NULL,
  agent_id              uuid REFERENCES agent(agent_id) ON DELETE SET NULL,
  agent_hint            text CHECK (agent_hint IS NULL OR length(agent_hint) <= 200),
  category              text NOT NULL CHECK (category IN ('algorithmic_discrimination','safety','privacy','security',
                                                          'misleading_output','unauthorized_action','other')),
  severity              text NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high','critical')),
  summary               text NOT NULL CHECK (length(summary) BETWEEN 1 AND 200),
  description           text NOT NULL CHECK (length(description) BETWEEN 1 AND 20000),
  occurred_on           date,
  anonymous             boolean NOT NULL,
  reporter_id           text,
  source                text NOT NULL CHECK (source IN ('in_app','public_form')),
  receipt_hash          text NOT NULL UNIQUE,
  status                text NOT NULL DEFAULT 'new' CHECK (status IN ('new','triaging','investigating','resolved','dismissed')),
  triage_due_at         timestamptz NOT NULL DEFAULT now() + interval '7 days',
  regulator             text,
  regulator_due_at      timestamptz,
  regulator_notified_at timestamptz,
  assignee_id           text,
  resolution            text CHECK (resolution IS NULL OR length(resolution) <= 20000),
  reporter_note         text CHECK (reporter_note IS NULL OR length(reporter_note) <= 2000),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, seq),
  CHECK (anonymous = (reporter_id IS NULL))
);
CREATE INDEX ai_incident_report_status ON ai_incident_report (tenant_id, status, created_at DESC);
CREATE INDEX ai_incident_report_agent ON ai_incident_report (tenant_id, agent_id) WHERE agent_id IS NOT NULL;
CREATE TRIGGER ai_incident_report_touch BEFORE UPDATE ON ai_incident_report FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

ALTER TABLE ai_incident_report ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_incident_report FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_incident_report USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

-- Existing tenants: new mappings, the evidence attributes, and the intake questions that scope the
-- packs. New tenants get the same from seedMappings and DEFAULT_QUESTIONNAIRE.
DO $$
DECLARE
  t record;
  q record;
  qs jsonb;
  out jsonb;
  el jsonb;
BEGIN
  FOR t IN SELECT tenant_id FROM tenant LOOP
    PERFORM set_config('app.tenant_id', t.tenant_id::text, true);

    INSERT INTO control_mapping (tenant_id, control_id, evidence_type, applies_when)
    SELECT t.tenant_id, m.control_id, m.evidence_type, m.applies_when::jsonb FROM (VALUES
      ('eu_ai_act.art73','incident_reporting','{"eu_classes":["high"]}'),
      ('co_admt.pre_use_notice','disclosure','{"us_states":["CO"],"consequential":true}'),
      ('co_admt.adverse_outcome','decision_explanation','{"us_states":["CO"],"consequential":true}'),
      ('co_admt.correction','consumer_rights','{"us_states":["CO"],"consequential":true}'),
      ('co_admt.human_review','human_review','{"us_states":["CO"],"consequential":true}'),
      ('co_admt.developer_docs','model_card','{"us_states":["CO"],"consequential":true}'),
      ('co_admt.anti_discrimination','evaluation','{"us_states":["CO"],"consequential":true}'),
      ('co_admt.anti_discrimination','incident_reporting','{"us_states":["CO"],"consequential":true}'),
      ('ca_ai.ccpa_admt_notice','disclosure','{"us_states":["CA"],"consequential":true}'),
      ('ca_ai.ccpa_admt_opt_out','consumer_rights','{"us_states":["CA"],"consequential":true}'),
      ('ca_ai.ccpa_admt_access','decision_explanation','{"us_states":["CA"],"consequential":true}'),
      ('ca_ai.ccpa_risk_assessment','risk_assessment','{"us_states":["CA"],"consequential":true}'),
      ('ca_ai.feha_ads_testing','evaluation','{"us_states":["CA"],"domains":["employment"]}'),
      ('ca_ai.feha_ads_records','audit','{"us_states":["CA"],"domains":["employment"]}'),
      ('ca_ai.sb947_human_review','human_review','{"us_states":["CA"],"domains":["employment"]}'),
      ('ca_ai.bot_disclosure','disclosure','{"us_states":["CA"],"interacts":true}'),
      ('ca_ai.human_handoff','human_review','{"us_states":["CA"],"interacts":true}'),
      ('ca_ai.genai_transparency','disclosure','{"us_states":["CA"],"generates_content":true}'),
      ('ca_ai.safety_incidents','incident_reporting','{"us_states":["CA"]}')
    ) AS m(control_id, evidence_type, applies_when)
    ON CONFLICT DO NOTHING;

    INSERT INTO custom_attribute_def (tenant_id, key, label, type) VALUES
      (t.tenant_id, 'disclosure_text', 'AI disclosure or pre-use notice text', 'string'),
      (t.tenant_id, 'model_card_url', 'Model card or developer documentation', 'url'),
      (t.tenant_id, 'evaluation_ref', 'Evaluation or bias test report', 'string'),
      (t.tenant_id, 'decision_explanation_url', 'Adverse decision explanation template', 'url'),
      (t.tenant_id, 'consumer_rights_url', 'Consumer rights process (opt-out, correction, appeal)', 'url'),
      (t.tenant_id, 'human_review_process', 'Human review and reconsideration process', 'string')
    ON CONFLICT DO NOTHING;

    -- Latest default questionnaire: ask for US states and let US agents name a decision domain.
    SELECT questionnaire_id, schema INTO q FROM questionnaire
      WHERE tenant_id = t.tenant_id AND key = 'default' AND active ORDER BY version DESC LIMIT 1;
    IF q.questionnaire_id IS NOT NULL AND jsonb_typeof(q.schema->'questions') = 'array'
       AND NOT jsonb_path_exists(q.schema, '$.questions[*] ? (@.id == "us_states")') THEN
      qs := q.schema->'questions';
      out := '[]'::jsonb;
      FOR el IN SELECT e FROM jsonb_array_elements(qs) AS e LOOP
        IF el->>'id' = 'regulated_domain' THEN
          out := out || jsonb_build_array(jsonb_build_object(
            'id','us_states','label','Which US states are its users or affected people in?','type','multiselect','required',false,
            'options', jsonb_build_array('California','Colorado','Other US state'),'showIf', jsonb_build_object('regions','US')));
          el := jsonb_set(el, '{showIf}', '{"regions":["EU","US"]}'::jsonb);
          IF jsonb_typeof(el->'options') = 'array' THEN
            IF NOT (el->'options') ? 'housing' THEN el := jsonb_set(el, '{options}', (el->'options') || '["housing"]'::jsonb); END IF;
            IF NOT (el->'options') ? 'healthcare' THEN el := jsonb_set(el, '{options}', (el->'options') || '["healthcare"]'::jsonb); END IF;
          END IF;
        END IF;
        out := out || jsonb_build_array(el);
      END LOOP;
      UPDATE questionnaire SET schema = jsonb_set(q.schema, '{questions}', out) WHERE questionnaire_id = q.questionnaire_id;
    END IF;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
