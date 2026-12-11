package bundle

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// The control plane (Node) signs bundles; this verifies a bundle it produced, byte for byte.
func TestVerifiesNodeSignedBundle(t *testing.T) {
	raw, err := os.ReadFile("testdata/node_signed_bundle.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		PublicKeyPEM string   `json:"public_key_pem"`
		Envelope     Envelope `json:"envelope"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	pub, err := ParsePublicKey(fx.PublicKeyPEM)
	if err != nil {
		t.Fatal(err)
	}
	m, err := Verify(pub, fx.Envelope)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	if m.Agents[0].Name != "Bot – ünïcode" || m.Agents[0].Contract.CostCapMonthly != 100 {
		t.Fatalf("unexpected manifest %+v", m.Agents[0])
	}
	tampered := fx.Envelope
	tampered.Payload = strings.Replace(tampered.Payload, `"risk_tier":2`, `"risk_tier":3`, 1)
	if _, err := Verify(pub, tampered); err == nil {
		t.Fatal("tampered payload verified")
	}
	tampered.SHA256 = sha(tampered.Payload)
	if _, err := Verify(pub, tampered); err == nil || !strings.Contains(err.Error(), "signature") {
		t.Fatalf("tampered payload with fixed digest: %v", err)
	}
}
