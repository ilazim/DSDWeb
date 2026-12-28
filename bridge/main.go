// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type config struct {
	mode, endpoint, rig, origin string
}

func (c config) validate() error {
	switch c.mode {
	case "rtl-tcp", "pcm-tcp", "pcm-udp":
	default:
		return errors.New("mode must be rtl-tcp, pcm-tcp or pcm-udp")
	}
	if c.mode == "rtl-tcp" && c.rig != "" {
		return errors.New("rigctl is for PCM input; rtl_tcp tunes through its own connection")
	}
	if c.mode == "pcm-udp" {
		if _, err := validPort(c.endpoint); err != nil {
			return errors.New("UDP endpoint must be a port on 127.0.0.1")
		}
	} else if err := validatePeer(c.endpoint); err != nil {
		return err
	}
	if c.rig != "" {
		if err := validatePeer(c.rig); err != nil {
			return err
		}
	}
	return validateOrigin(c.origin)
}

func validateOrigin(origin string) error {
	if origin == "" {
		return nil
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || origin != "https://"+u.Host {
		return errors.New("origin must be an exact HTTPS origin, without a path or credentials")
	}
	return nil
}

func validatePeer(peer string) error {
	host, port, err := net.SplitHostPort(peer)
	if err != nil || host == "" {
		return errors.New("TCP endpoint must be host:port")
	}
	_, err = validPort(port)
	return err
}

func validPort(port string) (int, error) {
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return 0, errors.New("port must be 1–65535")
	}
	return n, nil
}

func loopback(port int) string { return net.JoinHostPort("127.0.0.1", strconv.Itoa(port)) }

func main() {
	var cfg config
	port := flag.Int("port", 8765, "WebSocket port on 127.0.0.1 (0 chooses a free port)")
	lanListen := flag.String("lan-listen", "", "serve LAN pairing only on this address:port")
	lanCert := flag.String("lan-cert", "", "TLS certificate for LAN pairing")
	lanKey := flag.String("lan-key", "", "TLS private key for LAN pairing")
	lanApp := flag.String("lan-app", "", "serve a built web app as well as LAN pairing (optional)")
	lanAppOrigin := flag.String("lan-app-origin", "", "exact HTTPS origin of the bridge-served app when different from -origin")
	lanGuestOrigin := flag.String("lan-guest-origin", "", "exact additional HTTPS app origin allowed to submit LAN pairing offers only")
	flag.StringVar(&cfg.mode, "mode", "rtl-tcp", "rtl-tcp, pcm-tcp or pcm-udp")
	flag.StringVar(&cfg.endpoint, "endpoint", "", "upstream TCP host:port or local UDP port")
	flag.StringVar(&cfg.rig, "rigctl", "", "optional SDR++ rigctl host:port in PCM mode")
	flag.StringVar(&cfg.origin, "origin", "", "additional allowed HTTPS app origin")
	flag.Parse()
	if err := validateLanGuestOrigin(*lanListen, cfg.origin, *lanAppOrigin, *lanGuestOrigin); err != nil {
		log.Fatal(err)
	}
	if *lanListen != "" {
		if err := validateLanConfig(*lanListen, cfg.origin, *lanCert, *lanKey); err != nil {
			log.Fatal(err)
		}
		if *lanAppOrigin != "" {
			if *lanApp == "" {
				log.Fatal("-lan-app-origin requires -lan-app")
			}
			if err := validateOrigin(*lanAppOrigin); err != nil {
				log.Fatal(err)
			}
		}
		var secret [24]byte
		rand.Read(secret[:])
		token := base64.RawURLEncoding.EncodeToString(secret[:])
		server := &http.Server{Addr: *lanListen, Handler: lanHandler(cfg.origin, token, *lanApp, *lanAppOrigin, *lanGuestOrigin),
			ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 30 * time.Second,
			IdleTimeout: 10 * time.Second, MaxHeaderBytes: 8192}
		fmt.Printf("LAN pairing listening on %s\nHost token: %s\n", *lanListen, token)
		log.Fatal(server.ListenAndServeTLS(*lanCert, *lanKey))
	}
	if cfg.endpoint == "" {
		cfg.endpoint = map[string]string{"rtl-tcp": "127.0.0.1:1234", "pcm-tcp": "127.0.0.1:7355", "pcm-udp": "7355"}[cfg.mode]
	}
	if err := cfg.validate(); err != nil {
		log.Fatal(err)
	}
	listener, err := net.Listen("tcp4", loopback(*port))
	if err != nil {
		log.Fatal(err)
	}
	var secret [24]byte
	if _, err := rand.Read(secret[:]); err != nil {
		log.Fatal(err)
	}
	token := base64.RawURLEncoding.EncodeToString(secret[:])
	server := &http.Server{Handler: newBridge(cfg, token), ReadHeaderTimeout: 3 * time.Second,
		WriteTimeout: 5 * time.Second, IdleTimeout: 5 * time.Second, MaxHeaderBytes: 8192}
	fmt.Printf("Bridge URL: ws://%s/bridge\nPairing token: %s\n", listener.Addr(), token)
	log.Fatal(server.Serve(listener))
}

func allowedOrigin(origin, production string) bool {
	if production != "" && origin == production {
		return true
	}
	hostport, ok := strings.CutPrefix(origin, "http://")
	if !ok {
		return false
	}
	host, port, err := net.SplitHostPort(hostport)
	if err != nil || (host != "localhost" && host != "127.0.0.1" && host != "::1") {
		return false
	}
	switch port {
	case "5173", "4173", "8791", "8792", "8793", "8794":
		return true
	}
	return false
}
