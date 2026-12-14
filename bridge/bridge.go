// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const ioTimeout = 3 * time.Second

type limiter struct {
	mu          sync.Mutex
	last        time.Time
	credit      float64
	rate, burst float64
}

func (l *limiter) allow(now time.Time, cost float64) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.last.IsZero() {
		l.credit = l.burst
	} else {
		l.credit = min(l.burst, l.credit+now.Sub(l.last).Seconds()*l.rate)
	}
	l.last = now
	if l.credit < cost {
		return false
	}
	l.credit -= cost
	return true
}

type bridge struct {
	cfg      config
	token    string
	attempts limiter
	pairing  chan struct{}
	active   chan struct{}
}

func newBridge(cfg config, token string) *bridge {
	return &bridge{cfg: cfg, token: token, attempts: limiter{rate: 4, burst: 12},
		pairing: make(chan struct{}, 4), active: make(chan struct{}, 1)}
}

func (b *bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || r.URL.Path != "/bridge" || r.URL.RawQuery != "" {
		http.NotFound(w, r)
		return
	}
	host, _, err := net.SplitHostPort(r.Host)
	if err != nil || host != "127.0.0.1" || len(r.Header.Values("Origin")) != 1 || !allowedOrigin(r.Header.Get("Origin"), b.cfg.origin) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	if !websocket.IsWebSocketUpgrade(r) {
		http.Error(w, "WebSocket required", http.StatusBadRequest)
		return
	}
	if !b.attempts.allow(time.Now(), 1) {
		http.Error(w, "Too many pairing attempts", http.StatusTooManyRequests)
		return
	}
	select {
	case b.pairing <- struct{}{}:
	default:
		http.Error(w, "Busy", http.StatusServiceUnavailable)
		return
	}
	reserved := true
	defer func() {
		if reserved {
			<-b.pairing
		}
	}()
	upgrader := websocket.Upgrader{HandshakeTimeout: ioTimeout, CheckOrigin: func(*http.Request) bool { return true }}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	s := session{ws: ws}
	ws.SetReadLimit(128)
	_ = ws.SetReadDeadline(time.Now().Add(ioTimeout))
	kind, data, err := ws.ReadMessage()
	if err != nil || kind != websocket.TextMessage || subtle.ConstantTimeCompare(data, []byte(b.token)) != 1 {
		s.close(websocket.ClosePolicyViolation, "Pairing rejected")
		return
	}
	source := "pcm"
	if b.cfg.mode == "rtl-tcp" {
		source = "rtl-tcp"
	}
	if s.write(websocket.TextMessage, []byte("paired:"+source+":"+strconv.FormatBool(b.cfg.rig != ""))) != nil {
		return
	}
	_ = ws.SetReadDeadline(time.Now().Add(20 * time.Second))
	kind, data, err = ws.ReadMessage()
	if err != nil || kind != websocket.TextMessage || string(data) != "start" {
		s.close(websocket.ClosePolicyViolation, "Expected start")
		return
	}
	<-b.pairing
	reserved = false
	select {
	case b.active <- struct{}{}:
		defer func() { <-b.active }()
	default:
		s.close(websocket.CloseTryAgainLater, "A bridge session is already streaming")
		return
	}
	_ = ws.SetReadDeadline(time.Time{})
	b.stream(r.Context(), &s)
}

type session struct {
	ws     *websocket.Conn
	writes sync.Mutex
}

func (s *session) write(kind int, data []byte) error {
	s.writes.Lock()
	defer s.writes.Unlock()
	_ = s.ws.SetWriteDeadline(time.Now().Add(ioTimeout))
	return s.ws.WriteMessage(kind, data)
}

func (s *session) close(code int, reason string) {
	_ = s.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
}

func (b *bridge) stream(ctx context.Context, s *session) {
	dialer := net.Dialer{Timeout: ioTimeout}
	var upstream net.Conn
	var err error
	if b.cfg.mode == "pcm-udp" {
		port, _ := validPort(b.cfg.endpoint)
		upstream, err = net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: port})
	} else {
		upstream, err = dialer.DialContext(ctx, "tcp", b.cfg.endpoint)
	}
	if err != nil {
		s.close(websocket.CloseInternalServerErr, "Sample source unavailable")
		return
	}
	defer upstream.Close()

	var rig net.Conn
	if b.cfg.rig != "" {
		rig, err = dialer.DialContext(ctx, "tcp", b.cfg.rig)
		if err != nil {
			s.close(websocket.CloseInternalServerErr, "Rigctl unavailable")
			return
		}
		defer rig.Close()
	}
	var header [12]byte
	if b.cfg.mode == "rtl-tcp" {
		_ = upstream.SetReadDeadline(time.Now().Add(ioTimeout))
		_, err := io.ReadFull(upstream, header[:])
		if err != nil || string(header[:4]) != "RTL0" {
			s.close(websocket.CloseInternalServerErr, "Invalid rtl_tcp header")
			return
		}
		_ = upstream.SetReadDeadline(time.Time{})
	}
	if s.write(websocket.TextMessage, []byte("stream")) != nil ||
		b.cfg.mode == "rtl-tcp" && s.write(websocket.BinaryMessage, header[:]) != nil {
		return
	}

	// Closing either side unblocks the other pump; join it before releasing the session slot.
	controlsDone := make(chan struct{})
	go func() {
		defer close(controlsDone)
		defer upstream.Close()
		b.controls(s, upstream, rig)
	}()
	_ = relaySamples(upstream, b.cfg.mode == "pcm-udp", func(data []byte) error {
		return s.write(websocket.BinaryMessage, data)
	})
	s.close(websocket.CloseNormalClosure, "Sample stream ended")
	_ = s.ws.Close()
	if rig != nil {
		_ = rig.Close()
	}
	<-controlsDone
}

func relaySamples(reader io.Reader, datagrams bool, send func([]byte) error) error {
	size := 32 * 1024
	if datagrams {
		size = 65536
	}
	buf := make([]byte, size)
	carry := 0
	for {
		n, err := reader.Read(buf[carry:])
		n += carry
		if !datagrams || n%2 == 0 {
			even := n &^ 1
			if even > 0 {
				if err := send(buf[:even]); err != nil {
					return err
				}
			}
			carry = n - even
			if carry != 0 {
				buf[0] = buf[even]
			}
		}
		if err != nil {
			return err
		}
	}
}

func validRTL(data []byte) bool {
	if len(data) != 5 {
		return false
	}
	v := binary.BigEndian.Uint32(data[1:])
	switch data[0] {
	case 1:
		return v >= 100000 && v <= 2000000000 // frequency Hz
	case 2:
		return v >= 225001 && v <= 3200000 // sample rate
	case 3, 14:
		return v <= 1 // gain mode, bias tee
	case 4:
		return int32(v) >= -100 && int32(v) <= 500 // gain in tenths of a dB
	case 5:
		return int32(v) >= -300 && int32(v) <= 300 // PPM
	case 7, 8:
		return v <= 1 // RTL AGC
	case 9:
		return v <= 2 // direct sampling
	case 10:
		return v <= 1 // offset tuning
	default:
		return false
	}
}

var rigMode = regexp.MustCompile(`^M (FM|NFM|AM) [0-9]{1,7}\n$`)

func rigReplyLines(command string) int {
	switch command {
	case "f\n":
		return 1
	case "m\n":
		return 2
	}
	if rigMode.MatchString(command) {
		return 1
	}
	if len(command) >= 4 && len(command) <= 13 && command[:2] == "F " && command[len(command)-1] == '\n' {
		hz, err := strconv.ParseUint(command[2:len(command)-1], 10, 32)
		if err == nil && hz >= 100000 && hz <= 2147483647 {
			return 1
		}
	}
	return 0
}

func exchangeRig(conn net.Conn, reader *bufio.Reader, command []byte, lines int) ([]byte, error) {
	_ = conn.SetDeadline(time.Now().Add(1200 * time.Millisecond))
	if _, err := conn.Write(command); err != nil {
		return nil, err
	}
	var reply []byte
	for range lines {
		line, err := reader.ReadSlice('\n')
		if err != nil {
			return nil, err
		}
		reply = append(reply, line...)
		if len(reply) > 256 {
			return nil, errors.New("rigctl reply too large")
		}
		if len(line) >= 5 && string(line[:5]) == "RPRT " {
			break
		}
	}
	return reply, nil
}

func (b *bridge) controls(s *session, upstream, rig net.Conn) {
	commands := limiter{rate: 40, burst: 32}
	var reader *bufio.Reader
	if rig != nil {
		reader = bufio.NewReaderSize(rig, 256)
	}
	for {
		kind, data, err := s.ws.ReadMessage()
		if err != nil {
			return
		}
		if !commands.allow(time.Now(), 1) {
			s.close(websocket.ClosePolicyViolation, "Control rate exceeded")
			return
		}
		if b.cfg.mode == "rtl-tcp" && kind == websocket.BinaryMessage && validRTL(data) {
			_ = upstream.SetWriteDeadline(time.Now().Add(ioTimeout))
			if _, err := upstream.Write(data); err != nil {
				return
			}
			continue
		}
		if lines := rigReplyLines(string(data)); rig != nil && kind == websocket.TextMessage && lines != 0 {
			reply, err := exchangeRig(rig, reader, data, lines)
			if err != nil {
				s.close(websocket.CloseInternalServerErr, "Rigctl reply failed")
				return
			}
			if s.write(websocket.TextMessage, reply) != nil {
				return
			}
			continue
		}
		s.close(websocket.ClosePolicyViolation, "Invalid control frame")
		return
	}
}
