package proxy

import (
	"bufio"
	"encoding/binary"
	"errors"
)

var errNotClientHello = errors.New("not a TLS ClientHello")

// peekClientHello reads (without consuming) the first TLS record and returns the server name
// from its ClientHello. The bytes stay in br for the TLS handshake or the tunnel.
func peekClientHello(br *bufio.Reader) ([]byte, string, error) {
	hdr, err := br.Peek(5)
	if err != nil {
		return nil, "", err
	}
	if hdr[0] != 22 {
		return nil, "", errNotClientHello
	}
	n := int(binary.BigEndian.Uint16(hdr[3:5]))
	if n <= 0 || n > 16384 {
		return nil, "", errNotClientHello
	}
	rec, err := br.Peek(5 + n)
	if err != nil {
		return nil, "", err
	}
	sni, err := serverName(rec[5:])
	return rec, sni, err
}

func serverName(h []byte) (string, error) {
	// Handshake header: type(1)=1, length(3); then version(2), random(32).
	if len(h) < 4+2+32+1 || h[0] != 1 {
		return "", errNotClientHello
	}
	p := h[4+2+32:]
	skip := func(lenBytes int) bool {
		if len(p) < lenBytes {
			return false
		}
		l := 0
		for i := 0; i < lenBytes; i++ {
			l = l<<8 | int(p[i])
		}
		if len(p) < lenBytes+l {
			return false
		}
		p = p[lenBytes+l:]
		return true
	}
	if !skip(1) || !skip(2) || !skip(1) { // session id, cipher suites, compression methods
		return "", errNotClientHello
	}
	if len(p) < 2 {
		return "", nil // no extensions
	}
	ext := p[2:]
	if l := int(binary.BigEndian.Uint16(p[:2])); l < len(ext) {
		ext = ext[:l]
	}
	for len(ext) >= 4 {
		typ := binary.BigEndian.Uint16(ext[:2])
		l := int(binary.BigEndian.Uint16(ext[2:4]))
		if len(ext) < 4+l {
			break
		}
		data := ext[4 : 4+l]
		ext = ext[4+l:]
		if typ != 0 || len(data) < 2 {
			continue
		}
		list := data[2:]
		for len(list) >= 3 {
			nt := list[0]
			nl := int(binary.BigEndian.Uint16(list[1:3]))
			if len(list) < 3+nl {
				break
			}
			if nt == 0 {
				return string(list[3 : 3+nl]), nil
			}
			list = list[3+nl:]
		}
	}
	return "", nil
}
