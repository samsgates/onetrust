package server

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"strings"

	"platform/gateway/internal/detect"
)

// Output policies on streamed responses (SSE and AWS event streams).
//
// The gateway cannot un-send text, so it holds a sliding window of the stream: chunks are
// buffered until about StreamWindowChars of text has accumulated, the window is checked with
// the output phase, and only then released. The last streamHoldback characters stay buffered
// and are checked again with the next window, so an e-mail address or secret that straddles
// two windows is still seen whole. On deny the stream ends with a provider-shaped error
// event; on redact the window's text is rewritten before it leaves the gateway. Mode
// "buffer" checks the whole response once before releasing anything; "off" relays as before.

const streamHoldback = 64

// chunk is one unit of a stream that can carry generated text.
type chunk interface {
	Text() (string, bool)
	SetText(string)
	Encode() []byte
}

type streamGuard struct {
	window  int // 0: check only at the end (buffer mode); negative: no checks (off)
	decide  func(text string) Outcome
	write   func([]byte) error
	onBlock func(o Outcome) []byte
	pending []chunk
	blocked bool
	last    Outcome
	checked bool
}

func (g *streamGuard) pendingText() (string, bool) {
	var b strings.Builder
	any := false
	for _, c := range g.pending {
		if t, ok := c.Text(); ok {
			b.WriteString(t)
			any = true
		}
	}
	return b.String(), any
}

// Push adds a chunk. It returns false once the stream has been blocked or the client left.
func (g *streamGuard) Push(c chunk) bool {
	if g.blocked {
		return false
	}
	if g.window < 0 { // checks off: relay as it arrives
		g.pending = append(g.pending, c)
		return g.emit(len(g.pending))
	}
	if _, isText := c.Text(); !isText {
		if _, anyText := g.pendingText(); !anyText {
			// Nothing generated is waiting: metadata chunks go straight out.
			g.pending = append(g.pending, c)
			return g.emit(len(g.pending))
		}
	}
	g.pending = append(g.pending, c)
	if g.window > 0 {
		if t, _ := g.pendingText(); len(t) >= g.window {
			return g.check(false)
		}
	}
	return true
}

// Finish checks and releases whatever is still held (end of stream).
func (g *streamGuard) Finish() bool {
	if g.blocked {
		return false
	}
	return g.check(true)
}

func (g *streamGuard) emit(n int) bool {
	for _, c := range g.pending[:n] {
		if err := g.write(c.Encode()); err != nil {
			g.blocked = true
			return false
		}
	}
	g.pending = append(g.pending[:0], g.pending[n:]...)
	return true
}

func (g *streamGuard) check(final bool) bool {
	text, anyText := g.pendingText()
	if !anyText || strings.TrimSpace(text) == "" {
		return g.emit(len(g.pending))
	}
	o := g.decide(text)
	g.last, g.checked = o, true
	switch {
	case o.Decision == "deny" || o.Decision == "throttle" || o.Decision == "require_approval":
		g.blocked = true
		_ = g.write(g.onBlock(o))
		g.pending = nil
		return false
	case len(o.RedactEntities) > 0:
		// Collapse the window's text into its first text chunk, redacted; empty the others.
		first := true
		for _, c := range g.pending {
			if _, ok := c.Text(); !ok {
				continue
			}
			if first {
				c.SetText(detect.Redact(text, o.RedactEntities))
				first = false
			} else {
				c.SetText("")
			}
		}
		return g.emit(len(g.pending))
	}
	if final {
		return g.emit(len(g.pending))
	}
	// Release everything except the chunks that hold the last streamHoldback characters.
	limit := len(text) - streamHoldback
	n, cum := 0, 0
	for i, c := range g.pending {
		t, _ := c.Text()
		if cum+len(t) > limit {
			break
		}
		cum += len(t)
		n = i + 1
	}
	if n == 0 && len(g.pending) > 1 {
		n = len(g.pending) - 1
	}
	return g.emit(n)
}

// ---- Server-sent events ----

type sseEvent struct {
	raw   []byte
	meta  [][]byte // event:, id:, retry: and comment lines, in order
	data  []byte
	obj   map[string]any
	text  string
	set   func(string)
	isTxt bool
	dirty bool
}

// readSSE returns the next event including its terminating blank line, or io.EOF.
func readSSE(br *bufio.Reader) (*sseEvent, error) {
	ev := &sseEvent{}
	var dataLines [][]byte
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			ev.raw = append(ev.raw, line...)
			trimmed := bytes.TrimRight(line, "\r\n")
			switch {
			case len(trimmed) == 0:
				ev.data = bytes.Join(dataLines, []byte("\n"))
				return ev, nil
			case bytes.HasPrefix(trimmed, []byte("data:")):
				d := bytes.TrimPrefix(trimmed, []byte("data:"))
				dataLines = append(dataLines, bytes.TrimPrefix(d, []byte(" ")))
			default:
				ev.meta = append(ev.meta, append([]byte(nil), trimmed...))
			}
		}
		if err != nil {
			if len(ev.raw) > 0 {
				ev.data = bytes.Join(dataLines, []byte("\n"))
				return ev, nil
			}
			return nil, err
		}
	}
}

func (e *sseEvent) parse() {
	if len(e.data) == 0 || e.data[0] != '{' {
		return
	}
	v, err := decodeJSON(e.data)
	if err != nil {
		return
	}
	m, ok := v.(map[string]any)
	if !ok {
		return
	}
	e.obj = m
	e.text, e.set, e.isTxt = streamText(m)
}

func (e *sseEvent) Text() (string, bool) { return e.text, e.isTxt }
func (e *sseEvent) SetText(s string) {
	if e.set != nil {
		e.set(s)
		e.text = s
		e.dirty = true
	}
}
func (e *sseEvent) Encode() []byte {
	if !e.dirty || e.obj == nil {
		return e.raw
	}
	var b bytes.Buffer
	for _, m := range e.meta {
		b.Write(m)
		b.WriteByte('\n')
	}
	d, _ := json.Marshal(e.obj)
	b.WriteString("data: ")
	b.Write(d)
	b.WriteString("\n\n")
	return b.Bytes()
}

// streamText finds the generated text in one streamed event across the OpenAI chat and
// Responses, Anthropic, Gemini (Vertex) and Bedrock Converse shapes, with a setter.
func streamText(m map[string]any) (string, func(string), bool) {
	if ch, ok := m["choices"].([]any); ok && len(ch) > 0 {
		if c0, ok := ch[0].(map[string]any); ok {
			if d, ok := c0["delta"].(map[string]any); ok {
				if s, ok := d["content"].(string); ok {
					return s, func(v string) { d["content"] = v }, true
				}
			}
			if s, ok := c0["text"].(string); ok { // legacy completions
				return s, func(v string) { c0["text"] = v }, true
			}
		}
	}
	if t, _ := m["type"].(string); t == "response.output_text.delta" {
		if s, ok := m["delta"].(string); ok {
			return s, func(v string) { m["delta"] = v }, true
		}
	}
	if d, ok := m["delta"].(map[string]any); ok { // Anthropic content_block_delta, Bedrock contentBlockDelta
		if s, ok := d["text"].(string); ok {
			return s, func(v string) { d["text"] = v }, true
		}
	}
	if cb, ok := m["contentBlockDelta"].(map[string]any); ok {
		if d, ok := cb["delta"].(map[string]any); ok {
			if s, ok := d["text"].(string); ok {
				return s, func(v string) { d["text"] = v }, true
			}
		}
	}
	if cands, ok := m["candidates"].([]any); ok && len(cands) > 0 {
		if c0, ok := cands[0].(map[string]any); ok {
			if content, ok := c0["content"].(map[string]any); ok {
				if parts, ok := content["parts"].([]any); ok {
					var b strings.Builder
					var texts []map[string]any
					for _, p := range parts {
						if pm, ok := p.(map[string]any); ok {
							if s, ok := pm["text"].(string); ok {
								b.WriteString(s)
								texts = append(texts, pm)
							}
						}
					}
					if len(texts) > 0 {
						return b.String(), func(v string) {
							for i, pm := range texts {
								if i == 0 {
									pm["text"] = v
								} else {
									pm["text"] = ""
								}
							}
						}, true
					}
				}
			}
		}
	}
	// Bedrock InvokeModel streams wrap the model's own event as base64 JSON in "bytes".
	if b64, ok := m["bytes"].(string); ok {
		raw, err := base64.StdEncoding.DecodeString(b64)
		if err == nil {
			if v, err := decodeJSON(raw); err == nil {
				if inner, ok := v.(map[string]any); ok {
					if s, set, ok := streamText(inner); ok {
						return s, func(val string) {
							set(val)
							out, _ := json.Marshal(inner)
							m["bytes"] = base64.StdEncoding.EncodeToString(out)
						}, true
					}
				}
			}
		}
	}
	return "", nil, false
}

// sseError is the stream-terminating error event in the provider's own shape.
func sseError(style, msg, decisionID string) []byte {
	var body map[string]any
	prefix := ""
	switch style {
	case "anthropic":
		prefix = "event: error\n"
		body = map[string]any{"type": "error", "error": map[string]any{"type": "permission_error", "message": msg}, "decision_id": decisionID}
	case "vertex":
		body = map[string]any{"error": map[string]any{"code": 403, "status": "PERMISSION_DENIED", "message": msg}, "decision_id": decisionID}
	default:
		body = map[string]any{"error": map[string]any{"message": msg, "type": "guardrail_denied", "code": "guardrail_denied", "decision_id": decisionID}}
	}
	b, _ := json.Marshal(body)
	return []byte(prefix + "data: " + string(b) + "\n\n")
}

// relaySSE relays an SSE body through a guard. onEvent sees every event first (usage metering).
func relaySSE(body io.Reader, g *streamGuard, flush func(), onEvent func(*sseEvent)) {
	br := bufio.NewReaderSize(body, 64<<10)
	for {
		ev, err := readSSE(br)
		if ev != nil {
			ev.parse()
			if onEvent != nil {
				onEvent(ev)
			}
			if !g.Push(ev) {
				flush()
				return
			}
			flush()
		}
		if err != nil {
			break
		}
	}
	g.Finish()
	flush()
}
