package server

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/crc32"
	"io"
)

// AWS event stream framing (application/vnd.amazon.eventstream), used by Bedrock's
// converse-stream and invoke-with-response-stream. Each message is:
// total length (4) | headers length (4) | prelude CRC32 (4) | headers | payload | message CRC32 (4).

type esMessage struct {
	headers []byte // raw header block, re-used when the payload is rewritten
	payload []byte
	raw     []byte
	obj     map[string]any
	text    string
	set     func(string)
	isTxt   bool
	dirty   bool
}

const maxEventStreamMessage = 16 << 20

func readEventStream(br *bufio.Reader) (*esMessage, error) {
	prelude := make([]byte, 12)
	if _, err := io.ReadFull(br, prelude); err != nil {
		return nil, err
	}
	total := binary.BigEndian.Uint32(prelude[0:4])
	hlen := binary.BigEndian.Uint32(prelude[4:8])
	if crc32.ChecksumIEEE(prelude[:8]) != binary.BigEndian.Uint32(prelude[8:12]) {
		return nil, errors.New("eventstream: prelude checksum mismatch")
	}
	if total < 16 || total > maxEventStreamMessage || hlen > total-16 {
		return nil, errors.New("eventstream: invalid lengths")
	}
	rest := make([]byte, total-12)
	if _, err := io.ReadFull(br, rest); err != nil {
		return nil, err
	}
	raw := append(prelude, rest...)
	if crc32.ChecksumIEEE(raw[:total-4]) != binary.BigEndian.Uint32(raw[total-4:]) {
		return nil, errors.New("eventstream: message checksum mismatch")
	}
	m := &esMessage{raw: raw, headers: raw[12 : 12+hlen], payload: raw[12+hlen : total-4]}
	if len(m.payload) > 0 && m.payload[0] == '{' {
		if v, err := decodeJSON(m.payload); err == nil {
			if obj, ok := v.(map[string]any); ok {
				m.obj = obj
				m.text, m.set, m.isTxt = streamText(obj)
			}
		}
	}
	return m, nil
}

func encodeEventStream(headers, payload []byte) []byte {
	total := uint32(12 + len(headers) + len(payload) + 4)
	var b bytes.Buffer
	_ = binary.Write(&b, binary.BigEndian, total)
	_ = binary.Write(&b, binary.BigEndian, uint32(len(headers)))
	_ = binary.Write(&b, binary.BigEndian, crc32.ChecksumIEEE(b.Bytes()[:8]))
	b.Write(headers)
	b.Write(payload)
	_ = binary.Write(&b, binary.BigEndian, crc32.ChecksumIEEE(b.Bytes()))
	return b.Bytes()
}

// esStringHeaders encodes string-typed headers (type 7).
func esStringHeaders(kv ...string) []byte {
	var b bytes.Buffer
	for i := 0; i+1 < len(kv); i += 2 {
		k, v := kv[i], kv[i+1]
		if len(k) > 255 {
			k = k[:255]
		}
		if len(v) > 65535 {
			v = v[:65535]
		}
		b.WriteByte(byte(len(k)))
		b.WriteString(k)
		b.WriteByte(7)
		_ = binary.Write(&b, binary.BigEndian, uint16(len(v)))
		b.WriteString(v)
	}
	return b.Bytes()
}

// esHeaders decodes the string headers of a message (others are skipped).
func esHeaders(h []byte) map[string]string {
	out := map[string]string{}
	for len(h) > 0 {
		n := int(h[0])
		if len(h) < 1+n+1 {
			break
		}
		name := string(h[1 : 1+n])
		typ := h[1+n]
		h = h[2+n:]
		size := 0
		switch typ {
		case 0, 1:
		case 2:
			size = 1
		case 3:
			size = 2
		case 4:
			size = 4
		case 5, 8:
			size = 8
		case 9:
			size = 16
		case 6, 7:
			if len(h) < 2 {
				return out
			}
			l := int(binary.BigEndian.Uint16(h[:2]))
			if len(h) < 2+l {
				return out
			}
			if typ == 7 {
				out[name] = string(h[2 : 2+l])
			}
			h = h[2+l:]
			continue
		default:
			return out
		}
		if len(h) < size {
			return out
		}
		h = h[size:]
	}
	return out
}

func (m *esMessage) Text() (string, bool) { return m.text, m.isTxt }
func (m *esMessage) SetText(s string) {
	if m.set != nil {
		m.set(s)
		m.text = s
		m.dirty = true
	}
}
func (m *esMessage) Encode() []byte {
	if !m.dirty || m.obj == nil {
		return m.raw
	}
	p, _ := json.Marshal(m.obj)
	return encodeEventStream(m.headers, p)
}

// eventStreamError ends a Bedrock stream with an exception message clients raise as an error.
func eventStreamError(msg, decisionID string) []byte {
	p, _ := json.Marshal(map[string]any{"message": msg, "decision_id": decisionID})
	return encodeEventStream(esStringHeaders(":message-type", "exception", ":exception-type", "validationException", ":content-type", "application/json"), p)
}

func relayEventStream(body io.Reader, g *streamGuard, flush func(), onMsg func(*esMessage)) {
	br := bufio.NewReaderSize(body, 64<<10)
	for {
		m, err := readEventStream(br)
		if err != nil {
			break
		}
		if onMsg != nil {
			onMsg(m)
		}
		if !g.Push(m) {
			flush()
			return
		}
		flush()
	}
	g.Finish()
	flush()
}
