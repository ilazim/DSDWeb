// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"bufio"
	"bytes"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/gorilla/websocket"
)

const token = "01234567890123456789012345678901"
const origin = "http://127.0.0.1:8791"

func TestOrigin(t *testing.T) {
	for _, value := range []string{origin, "http://localhost:5173", "http://[::1]:4173", "https://decoder.example"} {
		if !allowedOrigin(value, "https://decoder.example") {
			t.Errorf("rejected %s", value)
		}
	}
	for _, value := range []string{"", "null", "https://wrong.example", "http://localhost:9999", "http://localhost:5173/path", "http://localhost.evil:5173"} {
		if allowedOrigin(value, "https://decoder.example") {
			t.Errorf("accepted %s", value)
		}
	}
}

func TestRateLimit(t *testing.T) {
	l := limiter{rate: 4, burst: 2}
	now := time.Now()
	if !l.allow(now, 1) || !l.allow(now, 1) || l.allow(now, 1) || l.allow(now.Add(249*time.Millisecond), 1) || !l.allow(now.Add(251*time.Millisecond), 1) {
		t.Fatal("incorrect rate or burst")
	}
}

func TestFraming(t *testing.T) {
	var got []byte
	reader := iotest.OneByteReader(bytes.NewReader([]byte{1, 2, 3, 4, 5}))
	err := relaySamples(reader, false, func(frame []byte) error {
		if len(frame) != 2 {
			t.Fatalf("unaligned frame: %v", frame)
		}
		got = append(got, frame...)
		return nil
	})
	if err != io.EOF || !bytes.Equal(got, []byte{1, 2, 3, 4}) {
		t.Fatalf("%v: %v", got, err)
	}
	if validRTL([]byte{0xff, 0, 0, 0, 1}) || validRTL([]byte{1, 0}) || !validRTL([]byte{5, 255, 255, 255, 210}) {
		t.Fatal("incorrect RTL control validation")
	}
	if rigReplyLines("F 390450000\n") != 1 || rigReplyLines("m\n") != 2 || rigReplyLines("F 390450000\nq\n") != 0 || rigReplyLines("T 1\n") != 0 {
		t.Fatal("incorrect rigctl control validation")
	}
}

func dial(t *testing.T, server *httptest.Server, from string) (*websocket.Conn, *http.Response) {
	t.Helper()
	ws, response, _ := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/bridge", http.Header{"Origin": {from}})
	if ws != nil {
		t.Cleanup(func() { ws.Close() })
		_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	}
	if response != nil {
		t.Cleanup(func() { response.Body.Close() })
	}
	return ws, response
}

func message(t *testing.T, ws *websocket.Conn, kind int, want string) {
	t.Helper()
	k, got, err := ws.ReadMessage()
	if err != nil || k != kind || string(got) != want {
		t.Fatalf("message %d %q: %v; want %d %q", k, got, err, kind, want)
	}
}

func send(t *testing.T, ws *websocket.Conn, kind int, data string) {
	t.Helper()
	if err := ws.WriteMessage(kind, []byte(data)); err != nil {
		t.Fatal(err)
	}
}

func pair(t *testing.T, server *httptest.Server, mode string) *websocket.Conn {
	t.Helper()
	ws, _ := dial(t, server, origin)
	if ws == nil {
		t.Fatal("websocket upgrade failed")
	}
	send(t, ws, websocket.TextMessage, token)
	message(t, ws, websocket.TextMessage, "paired:"+mode)
	send(t, ws, websocket.TextMessage, "start")
	message(t, ws, websocket.TextMessage, "stream")
	return ws
}

func TestPairingAndAttemptLimit(t *testing.T) {
	b := newBridge(config{mode: "rtl-tcp"}, token)
	b.attempts = limiter{burst: 1}
	s := httptest.NewServer(b)
	defer s.Close()
	if ws, res := dial(t, s, "https://wrong.example"); ws != nil || res == nil || res.StatusCode != 403 {
		t.Fatal("origin was not rejected")
	}
	ws, _ := dial(t, s, origin)
	if ws == nil {
		t.Fatal("websocket upgrade failed")
	}
	send(t, ws, websocket.TextMessage, "wrong")
	if _, _, err := ws.ReadMessage(); !websocket.IsCloseError(err, websocket.ClosePolicyViolation) {
		t.Fatalf("wrong token: %v", err)
	}
	if ws, res := dial(t, s, origin); ws != nil || res == nil || res.StatusCode != 429 {
		t.Fatal("attempt was not limited")
	}
}

func listen(t *testing.T) *net.TCPListener {
	t.Helper()
	s, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func TestRTLIntegration(t *testing.T) {
	upstream := listen(t)
	commands := make(chan []byte, 1)
	header := "RTL0\x00\x00\x00\x05\x00\x00\x00\x00"
	go func() {
		conn, err := upstream.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = io.WriteString(conn, header[:3])
		_, _ = io.WriteString(conn, header[3:]+"IQ")
		packet := make([]byte, 5)
		if _, err := io.ReadFull(conn, packet); err == nil {
			commands <- packet
		}
		_, _ = io.Copy(io.Discard, conn)
	}()
	s := httptest.NewServer(newBridge(config{mode: "rtl-tcp", endpoint: upstream.Addr().String()}, token))
	defer s.Close()
	ws := pair(t, s, "rtl-tcp:false")
	message(t, ws, websocket.BinaryMessage, header)
	message(t, ws, websocket.BinaryMessage, "IQ")
	command := "\x01\x17\x45\xab\x90"
	send(t, ws, websocket.BinaryMessage, command)
	select {
	case data := <-commands:
		if string(data) != command {
			t.Fatalf("got %x", data)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("tune did not reach rtl_tcp")
	}
}

func TestPCMAndRigctlIntegration(t *testing.T) {
	for _, mode := range []string{"pcm-tcp", "pcm-udp"} {
		t.Run(mode, func(t *testing.T) {
			rig := listen(t)
			go func() {
				conn, err := rig.Accept()
				if err != nil {
					return
				}
				defer conn.Close()
				line, _ := bufio.NewReader(conn).ReadString('\n')
				if line == "F 390450000\n" {
					_, _ = io.WriteString(conn, "RP")
					_, _ = io.WriteString(conn, "RT 0\n")
				}
				_, _ = io.Copy(io.Discard, conn)
			}()
			var endpoint string
			if mode == "pcm-tcp" {
				upstream := listen(t)
				endpoint = upstream.Addr().String()
				go func() {
					conn, err := upstream.Accept()
					if err != nil {
						return
					}
					defer conn.Close()
					_, _ = conn.Write([]byte{1})
					_, _ = conn.Write([]byte{2})
					_, _ = io.Copy(io.Discard, conn)
				}()
			} else {
				udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
				if err != nil {
					t.Fatal(err)
				}
				endpoint = strconv.Itoa(udp.LocalAddr().(*net.UDPAddr).Port)
				udp.Close()
			}
			s := httptest.NewServer(newBridge(config{mode: mode, rig: rig.Addr().String(), endpoint: endpoint}, token))
			defer s.Close()
			ws := pair(t, s, "pcm:true")
			if mode == "pcm-udp" {
				conn, err := net.Dial("udp4", "127.0.0.1:"+endpoint)
				if err != nil {
					t.Fatal(err)
				}
				defer conn.Close()
				_, _ = conn.Write([]byte{99}) // malformed datagram is discarded, never joined
				_, _ = conn.Write([]byte{1, 2})
			}
			message(t, ws, websocket.BinaryMessage, "\x01\x02")
			send(t, ws, websocket.TextMessage, "F 390450000\n")
			message(t, ws, websocket.TextMessage, "RPRT 0\n")
		})
	}
}
