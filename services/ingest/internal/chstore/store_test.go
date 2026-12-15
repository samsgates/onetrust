package chstore

import (
	"os"
	"strings"
	"testing"
)

// The embedded copy must match the schema the Helm chart applies.
func TestSchemaMatchesDeployCopy(t *testing.T) {
	b, err := os.ReadFile("../../../../deploy/clickhouse/001_schema.sql")
	if err != nil {
		t.Skip("deploy copy not present in this build context")
	}
	if string(b) != Schema {
		t.Fatal("services/ingest/internal/chstore/schema.sql differs from deploy/clickhouse/001_schema.sql; copy it again")
	}
}

func TestStatements(t *testing.T) {
	st := Statements(Schema)
	if len(st) != 27 {
		t.Fatalf("expected 27 statements, got %d", len(st))
	}
	for _, s := range st {
		if strings.HasSuffix(s, ";") || strings.HasPrefix(strings.TrimSpace(s), "--") {
			t.Fatalf("bad statement %q", s)
		}
	}
}
