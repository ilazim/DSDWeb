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

func TestLanMailbox(t *testing.T) {
	const origin, appOrigin, token = "https://app.example.test", "https://receiver.example.test:8766", "host-token"
	server := httptest.NewTLSServer(lanMailbox(origin, token, appOrigin))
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
		{"https://other.test", token, http.StatusForbidden},
		{origin, "", http.StatusUnauthorized},
		{appOrigin, "", http.StatusUnauthorized},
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
		req.Header.Set("Origin", appOrigin)
		res, err := client.Do(req)
		if err != nil {
			result <- err.Error()
			return
		}
		defer res.Body.Close()
		if res.Header.Get("Access-Control-Allow-Origin") != appOrigin {
			result <- "local app origin was not allowed"
			return
		}
		text, _ := io.ReadAll(res.Body)
		result <- string(text)
	}()
	var offers []lanOffer
	deadline := time.Now().Add(time.Second)
	for len(offers) == 0 && time.Now().Before(deadline) {
		res := request(http.MethodPost, "/offers", origin, token, "")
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
	res := request(http.MethodPost, "/answer/"+offers[0].ID, origin, token, "dsdweb1.answer")
	res.Body.Close()
	if got := <-result; got != "dsdweb1.answer" {
		t.Fatalf("unexpected guest result: %q", got)
	}
}
