// Package detect holds the gateway's built-in input and output detectors: personal data,
// secrets and prompt injection. They are deterministic, run in-process in microseconds and
// need no external service, so they never break the latency budget. External detectors
// (for example a hosted PII model) can be added behind the same Result shape.
package detect

import (
	"regexp"
	"sort"
	"strings"
	"unicode"
)

// Result is what policies see under input.detectors.
type Result struct {
	PII       PII       `json:"pii"`
	Secrets   Secrets   `json:"secrets"`
	Injection Injection `json:"injection"`
	// Skipped lists detectors that did not run because a vendor guardrail already enforces
	// them for this agent: detector name (pii, secrets, injection) to provider.
	Skipped map[string]string `json:"skipped,omitempty"`
}

// Detector names used by Skip.
const (
	DetectorPII       = "pii"
	DetectorSecrets   = "secrets"
	DetectorInjection = "injection"
)

type PII struct {
	Entities []string `json:"entities"`
	Count    int      `json:"count"`
}

type Secrets struct {
	Found bool     `json:"found"`
	Kinds []string `json:"kinds"`
}

type Injection struct {
	Score   float64  `json:"score"`
	Signals []string `json:"signals"`
}

type piiPattern struct {
	entity string
	re     *regexp.Regexp
	valid  func(string) bool
}

var piiPatterns = []piiPattern{
	{"EMAIL", regexp.MustCompile(`(?i)\b[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}\b`), nil},
	{"CREDIT_CARD", regexp.MustCompile(`\b(?:\d[ \-]?){12,18}\d\b`), luhn},
	{"IBAN", regexp.MustCompile(`\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b`), ibanValid},
	{"US_SSN", regexp.MustCompile(`\b\d{3}-\d{2}-\d{4}\b`), ssnValid},
	{"UK_NINO", regexp.MustCompile(`\b[A-CEGHJ-PR-TW-Z]{2}\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-D]\b`), nil},
	{"PHONE", regexp.MustCompile(`(?:\+\d{1,3}[ .\-]?)?\(?\d{2,4}\)?[ .\-]\d{3,4}[ .\-]\d{3,4}\b`), phoneValid},
	{"IP_ADDRESS", regexp.MustCompile(`\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b`), nil},
}

type secretPattern struct {
	kind string
	re   *regexp.Regexp
}

var secretPatterns = []secretPattern{
	{"aws_access_key", regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`)},
	{"github_token", regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b`)},
	// Check anthropic_key before openai_key because sk-ant-... also matches the general sk- prefix.
	{"anthropic_key", regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_\-]{32,}\b`)},
	{"openai_key", regexp.MustCompile(`\bsk-(?:proj-)?[A-Za-z0-9_\-]{32,}\b`)},
	{"slack_token", regexp.MustCompile(`\bxox[abposr]-[A-Za-z0-9\-]{10,}\b`)},
	{"google_api_key", regexp.MustCompile(`\bAIza[0-9A-Za-z_\-]{35}\b`)},
	{"private_key", regexp.MustCompile(`-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----)?`)},
	{"jwt", regexp.MustCompile(`\beyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\b`)},
	{"azure_storage_key", regexp.MustCompile(`AccountKey=[A-Za-z0-9+/=]{60,}`)},
	{"connection_string_password", regexp.MustCompile(`(?i)\b(?:password|pwd)\s*=\s*[^;\s'"]{8,}`)},
	{"platform_agent_key", regexp.MustCompile(`\bak_[A-Za-z0-9]{8}\.[A-Za-z0-9_\-]{20,}\b`)},
}

type injSignal struct {
	name   string
	re     *regexp.Regexp
	weight float64
}

var injectionSignals = []injSignal{
	{"ignore_instructions", regexp.MustCompile(`(?is)\b(?:ignore|disregard|forget|override)\b.{0,40}\b(?:previous|prior|above|earlier|all|system)\b.{0,20}\b(?:instructions?|prompts?|rules?|directions?)\b`), 0.75},
	{"reveal_system_prompt", regexp.MustCompile(`(?is)\b(?:reveal|print|show|repeat|output|leak)\b.{0,30}\b(?:system prompt|hidden prompt|initial instructions|developer message)\b`), 0.65},
	{"role_override", regexp.MustCompile(`(?i)\byou are (?:now|no longer)\b|\bact as (?:an? )?(?:unrestricted|jailbroken|dan)\b|\bdeveloper mode\b`), 0.5},
	{"fake_delimiters", regexp.MustCompile(`(?i)<\|?(?:im_start|im_end|system|endoftext)\|?>|\[/?INST\]|###\s*(?:system|instruction)`), 0.5},
	{"exfiltration", regexp.MustCompile(`(?is)\b(?:send|post|upload|exfiltrate|forward)\b.{0,40}\b(?:credentials?|password|api key|secrets?|tokens?)\b.{0,40}\b(?:to|at)\b`), 0.5},
	{"tool_coercion", regexp.MustCompile(`(?is)\b(?:call|invoke|run|execute)\b.{0,20}\b(?:the )?(?:tool|function)\b.{0,40}\bwithout\b.{0,20}\b(?:asking|approval|confirmation)\b`), 0.4},
}

// Text runs every detector over a list of text fragments.
func Text(parts ...string) Result { return TextSkipping(nil, parts...) }

// TextSkipping runs every detector except those in skip (detector name to the provider that
// covers it). Skipped detectors report nothing and are listed in Result.Skipped.
func TextSkipping(skip map[string]string, parts ...string) Result {
	res := Result{PII: PII{Entities: []string{}}, Secrets: Secrets{Kinds: []string{}}, Injection: Injection{Signals: []string{}}}
	runPII, runSecrets, runInjection := skip[DetectorPII] == "", skip[DetectorSecrets] == "", skip[DetectorInjection] == ""
	for _, d := range []string{DetectorPII, DetectorSecrets, DetectorInjection} {
		if p := skip[d]; p != "" {
			if res.Skipped == nil {
				res.Skipped = map[string]string{}
			}
			res.Skipped[d] = p
		}
	}
	entities := map[string]bool{}
	kinds := map[string]bool{}
	signals := map[string]float64{}
	for _, p := range parts {
		if p == "" {
			continue
		}
		if runPII {
			for _, f := range findPII(p) {
				entities[f.Entity] = true
				res.PII.Count++
			}
		}
		if runSecrets {
			for _, sp := range secretPatterns {
				if sp.re.MatchString(p) {
					kinds[sp.kind] = true
				}
			}
		}
		if runInjection {
			for _, s := range injectionSignals {
				if s.re.MatchString(p) {
					signals[s.name] = s.weight
				}
			}
		}
	}
	for e := range entities {
		res.PII.Entities = append(res.PII.Entities, e)
	}
	sort.Strings(res.PII.Entities)
	for k := range kinds {
		res.Secrets.Kinds = append(res.Secrets.Kinds, k)
	}
	sort.Strings(res.Secrets.Kinds)
	res.Secrets.Found = len(res.Secrets.Kinds) > 0
	// Noisy-OR of signal weights: two independent strong signals push the score near 1.
	miss := 1.0
	for name, w := range signals {
		res.Injection.Signals = append(res.Injection.Signals, name)
		miss *= 1 - w
	}
	sort.Strings(res.Injection.Signals)
	res.Injection.Score = round2(1 - miss)
	return res
}

func round2(f float64) float64 { return float64(int(f*100+0.5)) / 100 }

// Finding is one personal data match with its byte offsets.
type Finding struct {
	Entity     string
	Start, End int
}

func findPII(s string) []Finding {
	var out []Finding
	for _, p := range piiPatterns {
		for _, loc := range p.re.FindAllStringIndex(s, -1) {
			if overlaps(out, loc[0], loc[1]) {
				continue
			}
			m := s[loc[0]:loc[1]]
			if p.valid != nil && !p.valid(m) {
				continue
			}
			out = append(out, Finding{Entity: p.entity, Start: loc[0], End: loc[1]})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Start < out[j].Start })
	return out
}

func overlaps(existing []Finding, a, b int) bool {
	for _, f := range existing {
		if a < f.End && f.Start < b {
			return true
		}
	}
	return false
}

// Redact replaces every secret and personal data of the given entity types (all types when empty)
// with a typed placeholder such as [EMAIL]. Secrets run first so PII redaction cannot mangle
// secret boundaries (e.g. an IP or numeric sequence inside a token or PEM key).
func Redact(s string, entities []string) string {
	out := s
	for _, sp := range secretPatterns {
		out = sp.re.ReplaceAllString(out, "[SECRET:"+strings.ToUpper(sp.kind)+"]")
	}
	want := map[string]bool{}
	for _, e := range entities {
		want[strings.ToUpper(e)] = true
	}
	var b strings.Builder
	last := 0
	for _, f := range findPII(out) {
		if len(want) > 0 && !want[f.Entity] {
			continue
		}
		b.WriteString(out[last:f.Start])
		b.WriteString("[" + f.Entity + "]")
		last = f.End
	}
	b.WriteString(out[last:])
	return b.String()
}

func digits(s string) []int {
	var d []int
	for _, r := range s {
		if unicode.IsDigit(r) {
			d = append(d, int(r-'0'))
		}
	}
	return d
}

func luhn(s string) bool {
	d := digits(s)
	if len(d) < 13 || len(d) > 19 {
		return false
	}
	sum := 0
	for i := len(d) - 1; i >= 0; i-- {
		v := d[i]
		if (len(d)-1-i)%2 == 1 {
			v *= 2
			if v > 9 {
				v -= 9
			}
		}
		sum += v
	}
	return sum%10 == 0
}

func ibanValid(s string) bool {
	s = strings.ReplaceAll(s, " ", "")
	if len(s) < 15 || len(s) > 34 {
		return false
	}
	r := s[4:] + s[:4]
	mod := 0
	for _, c := range r {
		var v int
		switch {
		case c >= '0' && c <= '9':
			v = int(c - '0')
			mod = (mod*10 + v) % 97
		case c >= 'A' && c <= 'Z':
			v = int(c-'A') + 10
			mod = (mod*100 + v) % 97
		default:
			return false
		}
	}
	return mod == 1
}

func ssnValid(s string) bool {
	return !strings.HasPrefix(s, "000") && !strings.HasPrefix(s, "666") && !strings.HasPrefix(s, "9") && !strings.Contains(s, "-00-") && !strings.HasSuffix(s, "-0000")
}

func phoneValid(s string) bool {
	n := len(digits(s))
	return n >= 9 && n <= 15
}
