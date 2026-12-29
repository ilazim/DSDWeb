// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLanAppServesGuideWithoutDirectoryListings(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"docs", "docs/media", "assets"} {
		if err := os.MkdirAll(filepath.Join(dir, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"index.html", "docs/index.html"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	handler := lanAppFiles(dir)
	for url, status := range map[string]int{
		"/?remote=1": http.StatusOK, "/docs/": http.StatusOK, "/docs/missing/": http.StatusNotFound,
		"/docs/media/": http.StatusNotFound, "/assets/": http.StatusNotFound,
	} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, url, nil))
		if response.Code != status {
			t.Errorf("%s: got %d, want %d", url, response.Code, status)
		}
	}
}

const (
	lanTestOrigin      = "https://host.example.test"
	lanTestAppOrigin   = "https://receiver.example.test:8766"
	lanTestGuestOrigin = "https://app.example.test"
	lanTestToken       = "host-token"
)

func TestLanMailbox(t *testing.T) {
	for _, from := range []string{lanTestOrigin, lanTestAppOrigin, lanTestGuestOrigin} {
		t.Run(from, func(t *testing.T) {
			guest := ""
			if from == lanTestGuestOrigin {
				guest = lanTestGuestOrigin
			}
			testLanMailbox(t, from, guest)
		})
	}
}

func testLanMailbox(t *testing.T, from, guestOrigin string) {
	app := t.TempDir()
	server := httptest.NewTLSServer(lanHandler(lanTestOrigin, lanTestToken, app, lanTestAppOrigin, guestOrigin))
	defer server.Close()
	client := server.Client()
	client.Timeout = 3 * time.Second
	request := func(method, path, from, auth, body string) *http.Response {
		t.Helper()
		req, err := http.NewRequest(method, server.URL+lanPath+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", from)
		if auth != "" {
			req.Header.Set("Authorization", "Bearer "+auth)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	for _, bad := range []struct {
		from, auth string
		status     int
	}{
		{"https://other.test", lanTestToken, http.StatusForbidden},
		{lanTestOrigin, "", http.StatusUnauthorized},
		{lanTestAppOrigin, "", http.StatusUnauthorized},
		{lanTestGuestOrigin, lanTestToken, http.StatusForbidden},
	} {
		res := request(http.MethodPost, "/offers", bad.from, bad.auth, "")
		res.Body.Close()
		if res.StatusCode != bad.status {
			t.Fatalf("offers: got %d, want %d", res.StatusCode, bad.status)
		}
	}
	result := make(chan string, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, server.URL+lanPath+"/offer", strings.NewReader("dsdweb-pair1.test"))
		req.Header.Set("Origin", from)
		res, err := client.Do(req)
		if err != nil {
			result <- err.Error()
			return
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK || res.Header.Get("Access-Control-Allow-Origin") != from {
			result <- "guest did not receive an authorized pairing response"
			return
		}
		text, _ := io.ReadAll(res.Body)
		result <- string(text)
	}()
	var offers []lanOffer
	deadline := time.Now().Add(time.Second)
	for len(offers) == 0 && time.Now().Before(deadline) {
		res := request(http.MethodPost, "/offers", lanTestOrigin, lanTestToken, "")
		err := json.NewDecoder(res.Body).Decode(&offers)
		res.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if len(offers) == 0 {
			time.Sleep(5 * time.Millisecond)
		}
	}
	if len(offers) != 1 || offers[0].Code != "dsdweb-pair1.test" {
		t.Fatalf("unexpected offers: %v", offers)
	}
	// Even a correct token and the real, claimed attempt ID cannot answer from the extra origin.
	res := request(http.MethodPost, "/answer/"+offers[0].ID, lanTestGuestOrigin, lanTestToken, "dsdweb1.other")
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden || res.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("extra guest origin could reach answer: %d %v", res.StatusCode, res.Header)
	}
	res = request(http.MethodPost, "/answer/"+offers[0].ID, lanTestAppOrigin, lanTestToken, "dsdweb1.answer")
	res.Body.Close()
	if got := <-result; got != "dsdweb1.answer" {
		t.Fatalf("unexpected guest result: %q", got)
	}
}

func TestLanGuestOriginScope(t *testing.T) {
	app := t.TempDir()
	if err := os.WriteFile(filepath.Join(app, "index.html"), []byte("App"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, directory := range []string{"", app} {
		name := "mailbox-only"
		if directory != "" {
			name = "with-static-app"
		}
		t.Run(name, func(t *testing.T) {
			serve := lanHandler(lanTestOrigin, lanTestToken, directory, lanTestAppOrigin, lanTestGuestOrigin)
			for _, tc := range []struct {
				name, from, method, path, preflightMethod string
				want                                      int
			}{
				{"post reaches normal offer validation", lanTestGuestOrigin, "POST", lanOfferPath, "", http.StatusBadRequest},
				{"POST preflight", lanTestGuestOrigin, "OPTIONS", lanOfferPath, "POST", http.StatusNoContent},
				{"wrong preflight method", lanTestGuestOrigin, "OPTIONS", lanOfferPath, "GET", http.StatusForbidden},
				{"missing preflight method", lanTestGuestOrigin, "OPTIONS", lanOfferPath, "", http.StatusForbidden},
				{"get", lanTestGuestOrigin, "GET", lanOfferPath, "", http.StatusForbidden},
				{"head", lanTestGuestOrigin, "HEAD", lanOfferPath, "", http.StatusForbidden},
				{"patch", lanTestGuestOrigin, "PATCH", lanOfferPath, "", http.StatusForbidden},
				{"host poll", lanTestGuestOrigin, "POST", lanPath + "/offers", "", http.StatusForbidden},
				{"host poll preflight", lanTestGuestOrigin, "OPTIONS", lanPath + "/offers", "POST", http.StatusForbidden},
				{"host answer preflight", lanTestGuestOrigin, "OPTIONS", lanPath + "/answer/id", "POST", http.StatusForbidden},
				{"other route", lanTestGuestOrigin, "POST", lanPath + "/unknown", "", http.StatusForbidden},
				{"offer suffix", lanTestGuestOrigin, "POST", lanOfferPath + "/", "", http.StatusForbidden},
				{"encoded offer", lanTestGuestOrigin, "POST", lanPath + "/%6Fffer", "", http.StatusForbidden},
				{"lookalike origin", lanTestGuestOrigin + ".evil.test", "POST", lanOfferPath, "", http.StatusForbidden},
				{"different port", lanTestGuestOrigin + ":8443", "POST", lanOfferPath, "", http.StatusForbidden},
				{"different case", strings.ToUpper(lanTestGuestOrigin), "POST", lanOfferPath, "", http.StatusForbidden},
				{"opaque origin", "null", "POST", lanOfferPath, "", http.StatusForbidden},
				{"no origin", "", "POST", lanOfferPath, "", http.StatusForbidden},
				{"original host preflight", lanTestOrigin, "OPTIONS", lanPath + "/offers", "POST", http.StatusNoContent},
			} {
				t.Run(tc.name, func(t *testing.T) {
					req := httptest.NewRequest(tc.method, tc.path, nil)
					if tc.from != "" {
						req.Header.Set("Origin", tc.from)
					}
					if tc.preflightMethod != "" {
						req.Header.Set("Access-Control-Request-Method", tc.preflightMethod)
					}
					req.Header.Set("Authorization", "Bearer "+lanTestToken)
					reply := httptest.NewRecorder()
					serve.ServeHTTP(reply, req)
					if reply.Code != tc.want {
						t.Fatalf("status = %d, want %d", reply.Code, tc.want)
					}
					header := reply.Header()
					if tc.want == http.StatusForbidden {
						if header.Get("Access-Control-Allow-Origin") != "" || header.Get("Access-Control-Allow-Private-Network") != "" {
							t.Fatalf("denied request got CORS permission: %v", header)
						}
						return
					}
					if header.Get("Access-Control-Allow-Origin") != tc.from || header.Get("Cache-Control") != "no-store" {
						t.Fatalf("incorrect response headers: %v", header)
					}
					if tc.preflightMethod != "" {
						wantHeaders := "Authorization, Content-Type"
						if tc.from == lanTestGuestOrigin {
							wantHeaders = "Content-Type"
						}
						if header.Get("Access-Control-Allow-Methods") != "POST" || header.Get("Access-Control-Allow-Private-Network") != "true" ||
							header.Get("Access-Control-Allow-Headers") != wantHeaders {
							t.Fatalf("incorrect preflight headers: %v", header)
						}
					}
				})
			}
		})
	}
	serve := lanHandler(lanTestOrigin, lanTestToken, app, lanTestAppOrigin, lanTestGuestOrigin)
	for _, method := range []string{http.MethodGet, http.MethodOptions} {
		req := httptest.NewRequest(method, "/", nil)
		req.Header.Set("Origin", lanTestGuestOrigin)
		reply := httptest.NewRecorder()
		serve.ServeHTTP(reply, req)
		if reply.Header().Get("Access-Control-Allow-Origin") != "" || reply.Header().Get("Cross-Origin-Opener-Policy") != "same-origin" ||
			reply.Header().Get("Cross-Origin-Embedder-Policy") != "credentialless" {
			t.Fatalf("guest origin changed static server headers: %v", reply.Header())
		}
	}
}

func TestValidateLanGuestOrigin(t *testing.T) {
	const listen = "192.168.1.10:8766"
	for _, guest := range []string{"", lanTestGuestOrigin, "https://app.example.test:8443", "https://xn--bcher-kva.example.test", "https://127.0.0.1:8443", "https://[::1]:8443"} {
		if err := validateLanGuestOrigin(listen, lanTestOrigin, lanTestAppOrigin, guest); err != nil {
			t.Errorf("valid origin %q: %v", guest, err)
		}
	}
	for _, guest := range []string{
		lanTestOrigin, lanTestAppOrigin, "null", "*", "http://app.example.test", "https://*.example.test",
		"https://app.example.test/", "https://app.example.test/path", "https://app.example.test?", "https://app.example.test#",
		"https://name:password@app.example.test", "https://app.example.test https://other.test", "https://app.example.test,https://other.test",
		"https://app.example.test:", "https://app.example.test:0", "https://app.example.test:443", "https://app.example.test:65536",
		"https://app.example.test:08443", "https://APP.example.test", "https://app..test", "https://[wrong]:8443", "https://[fe80::1%25eth0]",
		"https://192.168.1.999", "https://127.1", "https://0x7f000001", "https://bücher.example.test",
	} {
		if err := validateLanGuestOrigin(listen, lanTestOrigin, lanTestAppOrigin, guest); err == nil {
			t.Errorf("accepted invalid guest origin %q", guest)
		}
	}
	if err := validateLanGuestOrigin("", lanTestOrigin, "", lanTestGuestOrigin); err == nil {
		t.Error("accepted the guest flag outside LAN mode")
	}
	if err := validateLanGuestOrigin("", "", "", ""); err != nil {
		t.Errorf("changed the default non-LAN flags: %v", err)
	}
}
