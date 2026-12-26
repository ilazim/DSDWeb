// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const lanPath = "/lan-pair"
const lanOfferPath = lanPath + "/offer"

type lanOffer struct {
	ID   string `json:"id"`
	Code string `json:"code"`
}

type lanAttempt struct {
	lanOffer
	answer  chan string
	claimed bool
}

// The bridge carries the signed WebRTC offer and the answer. The browser host owns all invite and role decisions.
func lanMailbox(origin, token, appOrigin, guestOrigin string) http.Handler {
	var mu sync.Mutex
	pending := make(map[string]*lanAttempt)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestOrigin := r.Header.Get("Origin")
		guest := guestOrigin != "" && requestOrigin == guestOrigin
		w.Header().Add("Vary", "Origin")
		w.Header().Set("Cache-Control", "no-store")
		if guestOrigin != "" && r.Method == http.MethodOptions {
			w.Header().Add("Vary", "Access-Control-Request-Method")
		}
		// The extra origin must never reach the host token check or the host routes.
		if guest {
			preflight := r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") == http.MethodPost
			if len(r.Header.Values("Origin")) != 1 || r.URL.EscapedPath() != lanOfferPath || (r.Method != http.MethodPost && !preflight) {
				http.Error(w, "Origin not allowed", http.StatusForbidden)
				return
			}
		} else if requestOrigin != origin && (appOrigin == "" || requestOrigin != appOrigin) {
			http.Error(w, "Origin not allowed", http.StatusForbidden)
			return
		}
		w.Header().Set("Access-Control-Allow-Origin", requestOrigin)
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "POST")
			if guest {
				w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
			} else {
				w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			}
			w.Header().Set("Access-Control-Allow-Private-Network", "true")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == lanOfferPath {
			code, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16*1024))
			if err != nil || !strings.HasPrefix(string(code), "dsdweb-pair1.") {
				http.Error(w, "Invalid connection request", http.StatusBadRequest)
				return
			}
			var bytes [16]byte
			rand.Read(bytes[:])
			id := base64.RawURLEncoding.EncodeToString(bytes[:])
			attempt := &lanAttempt{lanOffer: lanOffer{ID: id, Code: string(code)}, answer: make(chan string, 1)}
			mu.Lock()
			if len(pending) >= 16 {
				mu.Unlock()
				http.Error(w, "Receiver is busy", http.StatusTooManyRequests)
				return
			}
			pending[id] = attempt
			mu.Unlock()
			defer func() { mu.Lock(); delete(pending, id); mu.Unlock() }()
			ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
			defer cancel()
			select {
			case answer := <-attempt.answer:
				if answer == "" {
					http.Error(w, "The receiver refused this invite or device", http.StatusForbidden)
					return
				}
				w.Header().Set("Content-Type", "text/plain; charset=utf-8")
				_, _ = io.WriteString(w, answer)
			case <-ctx.Done():
				http.Error(w, "The receiver did not answer. Check that sharing is on", http.StatusGatewayTimeout)
			}
			return
		}
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			http.Error(w, "Invalid host token", http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == lanPath+"/offers" {
			offers := []lanOffer{}
			mu.Lock()
			for _, attempt := range pending {
				if attempt.claimed {
					continue
				}
				attempt.claimed = true
				offers = append(offers, attempt.lanOffer)
			}
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(offers)
			return
		}
		if r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, lanPath+"/answer/") {
			answer, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16*1024))
			if err != nil || len(answer) > 0 && !strings.HasPrefix(string(answer), "dsdweb1.") {
				http.Error(w, "Invalid receiver answer", http.StatusBadRequest)
				return
			}
			mu.Lock()
			attempt := pending[strings.TrimPrefix(r.URL.Path, lanPath+"/answer/")]
			if attempt != nil && attempt.claimed {
				select {
				case attempt.answer <- string(answer):
				default:
				}
			}
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		http.NotFound(w, r)
	})
}

func validateLanConfig(listen, origin, cert, key string) error {
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return errors.New("LAN pairing requires a LAN IP address and port")
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || (!ip.IsPrivate() && !ip.IsLoopback()) {
		return errors.New("bind LAN pairing to a private or loopback address")
	}
	if _, err := validPort(port); err != nil {
		return err
	}
	if origin == "" {
		return errors.New("LAN pairing requires -origin with the exact app origin")
	}
	if err := validateOrigin(origin); err != nil {
		return err
	}
	if cert == "" || key == "" {
		return errors.New("LAN pairing requires -lan-cert and -lan-key for HTTPS")
	}
	return nil
}

var dnsOriginHost = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$`)
var ipv4LikeLabel = regexp.MustCompile(`^(?:[0-9]+|0x[0-9a-f]*)$`)

func validateLanGuestOrigin(listen, origin, appOrigin, guestOrigin string) error {
	if guestOrigin == "" {
		return nil
	}
	if listen == "" {
		return errors.New("-lan-guest-origin requires -lan-listen")
	}
	if guestOrigin == origin || guestOrigin == appOrigin {
		return errors.New("-lan-guest-origin must differ from -origin and -lan-app-origin")
	}
	invalid := errors.New("-lan-guest-origin must be an exact HTTPS origin as sent by the browser, without a path or credentials")
	u, err := url.Parse(guestOrigin)
	if err != nil || u.Scheme != "https" || guestOrigin != "https://"+u.Host {
		return invalid
	}
	name := u.Hostname()
	host := name
	if ip, err := netip.ParseAddr(name); err == nil && ip.Zone() == "" {
		host = ip.String()
		if ip.Is6() {
			host = "[" + host + "]"
		}
	} else {
		domain := strings.TrimSuffix(name, ".")
		lastLabel := domain[strings.LastIndexByte(domain, '.')+1:]
		if len(domain) > 253 || !dnsOriginHost.MatchString(domain) || ipv4LikeLabel.MatchString(lastLabel) {
			return invalid
		}
	}
	if port := u.Port(); port != "" {
		number, err := validPort(port)
		if err != nil || number == 443 {
			return invalid
		}
		host += ":" + strconv.Itoa(number)
	}
	if u.Host != host {
		return invalid
	}
	return nil
}

func lanHandler(origin, token, appDirectory, appOrigin, guestOrigin string) http.Handler {
	if appDirectory == "" {
		return lanMailbox(origin, token, "", guestOrigin)
	}
	mux := http.NewServeMux()
	mux.Handle(lanPath+"/", lanMailbox(origin, token, appOrigin, guestOrigin))
	mux.Handle("/", lanAppFiles(appDirectory))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
		w.Header().Set("Cross-Origin-Embedder-Policy", "credentialless")
		mux.ServeHTTP(w, r)
	})
}

func lanAppFiles(appDirectory string) http.Handler {
	files := http.FileServer(http.Dir(appDirectory))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Directory listings are not needed to run the app.
		if r.URL.Path != "/" && strings.HasSuffix(r.URL.Path, "/") {
			if !strings.HasPrefix(r.URL.Path, "/docs/") {
				http.NotFound(w, r)
				return
			}
			// Serve generated guide directories only when an actual index exists.
			index := filepath.Join(appDirectory, strings.TrimPrefix(r.URL.Path, "/"), "index.html")
			if info, err := os.Stat(index); err != nil || !info.Mode().IsRegular() {
				http.NotFound(w, r)
				return
			}
		}
		files.ServeHTTP(w, r)
	})
}
