package creds

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"sort"
	"strings"
	"time"
)

// AWSCredentials sign Bedrock calls with Signature Version 4.
type AWSCredentials struct {
	AccessKeyID     string `json:"access_key_id"`
	SecretAccessKey string `json:"secret_access_key"`
	SessionToken    string `json:"session_token,omitempty"`
}

// ParseAWS reads a stored credential: JSON {"access_key_id","secret_access_key","session_token"}
// or "ACCESS_KEY_ID:SECRET_ACCESS_KEY[:SESSION_TOKEN]". It returns false for anything else
// (for example a Bedrock API key, which is sent as a Bearer token instead).
func ParseAWS(v string) (AWSCredentials, bool) {
	v = strings.TrimSpace(v)
	var c AWSCredentials
	if strings.HasPrefix(v, "{") {
		if json.Unmarshal([]byte(v), &c) == nil && c.AccessKeyID != "" && c.SecretAccessKey != "" {
			return c, true
		}
		return c, false
	}
	parts := strings.SplitN(v, ":", 3)
	if len(parts) >= 2 && (strings.HasPrefix(parts[0], "AKIA") || strings.HasPrefix(parts[0], "ASIA")) && parts[1] != "" {
		c.AccessKeyID, c.SecretAccessKey = parts[0], parts[1]
		if len(parts) == 3 {
			c.SessionToken = parts[2]
		}
		return c, true
	}
	return c, false
}

func hmacSHA256(key []byte, data string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(data))
	return h.Sum(nil)
}

func hexSHA256(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// uriEncode follows SigV4: every byte except unreserved characters is percent-encoded; each
// path segment is encoded once more for services other than S3, as AWS does for Bedrock.
func uriEncode(s string, keepSlash bool) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '-', c == '_', c == '.', c == '~':
			b.WriteByte(c)
		case c == '/' && keepSlash:
			b.WriteByte(c)
		default:
			b.WriteString("%")
			b.WriteString(strings.ToUpper(hex.EncodeToString([]byte{c})))
		}
	}
	return b.String()
}

// SignV4 signs req (whose body is body) for service in region at time now.
func SignV4(req *http.Request, body []byte, c AWSCredentials, region, service string, now time.Time) {
	t := now.UTC()
	amzDate := t.Format("20060102T150405Z")
	day := t.Format("20060102")
	payloadHash := hexSHA256(body)
	req.Header.Set("x-amz-date", amzDate)
	if c.SessionToken != "" {
		req.Header.Set("x-amz-security-token", c.SessionToken)
	}
	host := req.URL.Host
	if req.Host != "" {
		host = req.Host
	}
	// Canonical headers: host plus every x-amz-* and content-type header.
	hdrs := map[string]string{"host": host}
	for k, vs := range req.Header {
		lk := strings.ToLower(k)
		if strings.HasPrefix(lk, "x-amz-") || lk == "content-type" {
			hdrs[lk] = strings.TrimSpace(strings.Join(vs, ","))
		}
	}
	names := make([]string, 0, len(hdrs))
	for k := range hdrs {
		names = append(names, k)
	}
	sort.Strings(names)
	var ch strings.Builder
	for _, n := range names {
		ch.WriteString(n + ":" + hdrs[n] + "\n")
	}
	signed := strings.Join(names, ";")
	// Canonical URI: decode each path segment and encode once for S3, twice for all other
	// AWS services (e.g. Bedrock model IDs containing ':').
	path := req.URL.Path
	if path == "" {
		path = "/"
	}
	segs := strings.Split(path, "/")
	for i, s := range segs {
		enc := uriEncode(s, false)
		if service != "s3" {
			enc = uriEncode(enc, false)
		}
		segs[i] = enc
	}
	canonURI := strings.Join(segs, "/")
	// Canonical query string: sorted, encoded.
	q := req.URL.Query()
	keys := make([]string, 0, len(q))
	for k := range q {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var qs []string
	for _, k := range keys {
		vals := append([]string(nil), q[k]...)
		sort.Strings(vals)
		for _, v := range vals {
			qs = append(qs, uriEncode(k, false)+"="+uriEncode(v, false))
		}
	}
	canonical := strings.Join([]string{req.Method, canonURI, strings.Join(qs, "&"), ch.String(), signed, payloadHash}, "\n")
	scope := day + "/" + region + "/" + service + "/aws4_request"
	toSign := strings.Join([]string{"AWS4-HMAC-SHA256", amzDate, scope, hexSHA256([]byte(canonical))}, "\n")
	k := hmacSHA256([]byte("AWS4"+c.SecretAccessKey), day)
	k = hmacSHA256(k, region)
	k = hmacSHA256(k, service)
	k = hmacSHA256(k, "aws4_request")
	sig := hex.EncodeToString(hmacSHA256(k, toSign))
	req.Header.Set("authorization", "AWS4-HMAC-SHA256 Credential="+c.AccessKeyID+"/"+scope+", SignedHeaders="+signed+", Signature="+sig)
}
