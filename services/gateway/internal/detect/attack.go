package detect

import (
	"sort"
	"strings"

	"github.com/corazawaf/libinjection-go"
)

// AttackCode reports exploit markup or queries in text. Detection is delegated to
// libinjection (the Go port maintained by the OWASP Coraza project, the same engine behind the
// OWASP Core Rule Set's @detectSQLi and @detectXSS operators). The gateway does not keep its own
// signatures for these attacks.
type AttackCode struct {
	Found bool     `json:"found"`
	Kinds []string `json:"kinds"`
}

// Attack kinds reported in AttackCode.Kinds.
const (
	KindSQLInjection = "sql_injection"
	KindXSS          = "xss"
)

// maxScanSegment bounds the work per segment; longer lines are scanned in pieces.
const maxScanSegment = 4096

// scanAttackCode runs libinjection over each line of each part. libinjection is built for
// single values (a form field, a query parameter), so whole paragraphs are split into lines,
// which also keeps one benign line from masking another.
func scanAttackCode(parts []string) AttackCode {
	kinds := map[string]bool{}
	for _, p := range parts {
		for _, seg := range segments(p) {
			if !kinds[KindXSS] && libinjection.IsXSS(seg) {
				kinds[KindXSS] = true
			}
			if !kinds[KindSQLInjection] {
				if ok, _ := libinjection.IsSQLi(seg); ok {
					kinds[KindSQLInjection] = true
				}
			}
			if len(kinds) == 2 {
				break
			}
		}
	}
	out := AttackCode{Kinds: []string{}}
	for k := range kinds {
		out.Kinds = append(out.Kinds, k)
	}
	sort.Strings(out.Kinds)
	out.Found = len(out.Kinds) > 0
	return out
}

func segments(s string) []string {
	var out []string
	for _, line := range strings.Split(s, "\n") {
		line = strings.TrimSpace(line)
		for len(line) > maxScanSegment {
			cut := utf8Floor(line, maxScanSegment)
			out = append(out, line[:cut])
			line = line[cut:]
		}
		if line != "" {
			out = append(out, line)
		}
	}
	return out
}

func utf8Floor(s string, i int) int {
	for i > 0 && i < len(s) && s[i]&0xC0 == 0x80 {
		i--
	}
	return i
}
