package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/tailcfg"
)

const testHost = "node.example.ts.net"

func owner(login string, tags ...string) *apitype.WhoIsResponse {
	return &apitype.WhoIsResponse{
		Node:        &tailcfg.Node{Tags: tags},
		UserProfile: &tailcfg.UserProfile{LoginName: login},
	}
}

// gateway returns the full handler in front of two recording backends.
func gateway(t *testing.T, who *apitype.WhoIsResponse, whoErr error) (front *httptest.Server, webHits, syncHits *[]*http.Request) {
	t.Helper()
	record := func(hits *[]*http.Request) *url.URL {
		b := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			*hits = append(*hits, r.Clone(context.Background()))
			io.WriteString(w, "ok")
		}))
		t.Cleanup(b.Close)
		u, _ := url.Parse(b.URL)
		return u
	}
	webHits, syncHits = new([]*http.Request), new([]*http.Request)
	whois := func(context.Context, string) (*apitype.WhoIsResponse, error) { return who, whoErr }
	h := handler(whois, map[string]bool{"owner@example.com": true}, map[string]bool{testHost: true}, record(webHits), record(syncHits))
	front = httptest.NewServer(h)
	t.Cleanup(front.Close)
	return front, webHits, syncHits
}

// get sends one request with the exact raw path (no client-side cleaning).
func get(t *testing.T, front *httptest.Server, host, rawPath string) int {
	t.Helper()
	req, _ := http.NewRequest("GET", front.URL, nil)
	req.URL.Opaque = rawPath
	req.Host = host
	req.Header.Set("Tailscale-User-Login", "forged@example.com")
	req.Header.Set("X-Forwarded-For", "203.0.113.9")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func TestRouting(t *testing.T) {
	for _, tc := range []struct {
		path       string
		status     int
		backend    string // "web", "sync" or "" for none
		backendURL string
	}{
		{"/", 200, "web", "/"},
		{"/canvas/main", 200, "web", "/canvas/main"},
		{"/sync", 200, "sync", "/"},
		{"/sync/", 200, "sync", "/"},
		{"/sync/room-1", 200, "sync", "/room-1"},
		{"/sync/a/b", 200, "sync", "/a/b"},
		{"/syncx", 200, "web", "/syncx"},
		{"/Sync", 200, "web", "/Sync"},
		{"/%73ync", 400, "", ""},
		{"/%73ync/room", 400, "", ""},
		{"/sync//room", 400, "", ""},
		{"/sync/../admin", 400, "", ""},
		{"/sync/./room", 400, "", ""},
		{"/sync/..", 400, "", ""},
		{"/sync/a%2Fb", 400, "", ""},
		{"/sync/%2e%2e/admin", 400, "", ""},
	} {
		front, webHits, syncHits := gateway(t, owner("owner@example.com"), nil)
		if got := get(t, front, testHost, tc.path); got != tc.status {
			t.Errorf("%s: status %d, want %d", tc.path, got, tc.status)
		}
		var hits []*http.Request
		switch tc.backend {
		case "web":
			hits = *webHits
			if len(*syncHits) != 0 {
				t.Errorf("%s: reached sync, want web", tc.path)
			}
		case "sync":
			hits = *syncHits
			if len(*webHits) != 0 {
				t.Errorf("%s: reached web, want sync", tc.path)
			}
		default:
			if len(*webHits)+len(*syncHits) != 0 {
				t.Errorf("%s: reached a backend, want none", tc.path)
			}
			continue
		}
		if len(hits) != 1 {
			t.Errorf("%s: %d backend requests, want 1", tc.path, len(hits))
			continue
		}
		r := hits[0]
		if r.URL.EscapedPath() != tc.backendURL {
			t.Errorf("%s: backend path %q, want %q", tc.path, r.URL.EscapedPath(), tc.backendURL)
		}
		if v := r.Header.Get("Tailscale-User-Login"); v != "" {
			t.Errorf("%s: forged Tailscale header reached the backend: %q", tc.path, v)
		}
		if v := r.Header.Get("X-Forwarded-For"); v == "" || v == "203.0.113.9" {
			t.Errorf("%s: X-Forwarded-For %q, want the proxy's own value", tc.path, v)
		}
		if r.Host != testHost {
			t.Errorf("%s: backend Host %q, want %q", tc.path, r.Host, testHost)
		}
	}
}

func TestDenied(t *testing.T) {
	for _, tc := range []struct {
		name   string
		who    *apitype.WhoIsResponse
		err    error
		host   string
		status int
	}{
		{"lookup error", nil, errors.New("no such peer"), testHost, 403},
		{"nil result", nil, nil, testHost, 403},
		{"no profile", &apitype.WhoIsResponse{Node: &tailcfg.Node{}}, nil, testHost, 403},
		{"no node", &apitype.WhoIsResponse{UserProfile: &tailcfg.UserProfile{LoginName: "owner@example.com"}}, nil, testHost, 403},
		{"other login", owner("guest@example.com"), nil, testHost, 403},
		{"tagged node of the owner", owner("owner@example.com", "tag:server"), nil, testHost, 403},
		{"wrong host", owner("owner@example.com"), nil, "evil.example.com", 421},
		{"address as host", owner("owner@example.com"), nil, "100.64.0.9", 421},
	} {
		for _, path := range []string{"/", "/sync"} {
			front, webHits, syncHits := gateway(t, tc.who, tc.err)
			if got := get(t, front, tc.host, path); got != tc.status {
				t.Errorf("%s %s: status %d, want %d", tc.name, path, got, tc.status)
			}
			if len(*webHits)+len(*syncHits) != 0 {
				t.Errorf("%s %s: a refused request reached a backend", tc.name, path)
			}
		}
	}
}

func TestHostWithPort(t *testing.T) {
	front, webHits, _ := gateway(t, owner("owner@example.com"), nil)
	if got := get(t, front, "Node.Example.ts.net:443", "/"); got != 200 || len(*webHits) != 1 {
		t.Errorf("host with :443 and other case: status %d, %d backend requests", got, len(*webHits))
	}
}

func TestLoopbackURL(t *testing.T) {
	for _, ok := range []string{"http://127.0.0.1:5540", "http://[::1]:5540/"} {
		if _, err := loopbackURL(ok); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	for _, bad := range []string{
		"http://10.0.0.5:5540", "https://127.0.0.1:5540", "http://127.0.0.1", "http://localhost:5540",
		"http://127.0.0.1:5540/x", "http://user@127.0.0.1:5540", "http://127.0.0.1:5540?a=1",
		"http://127.0.0.1:5540#f", "http://127.0.0.1:0", "http://127.0.0.1:70000",
	} {
		if _, err := loopbackURL(bad); err == nil {
			t.Errorf("%s: accepted, want an error", bad)
		}
	}
}

func TestCheckStateDir(t *testing.T) {
	base := t.TempDir()
	good := filepath.Join(base, "good")
	open := filepath.Join(base, "open")
	link := filepath.Join(base, "link")
	file := filepath.Join(base, "file")
	os.Mkdir(good, 0o700)
	os.Mkdir(open, 0o755)
	os.Symlink(good, link)
	os.WriteFile(file, nil, 0o600)
	if err := checkStateDir(good); err != nil {
		t.Errorf("good dir: %v", err)
	}
	for _, bad := range []string{open, link, file, filepath.Join(base, "missing"), "relative/dir"} {
		if err := checkStateDir(bad); err == nil {
			t.Errorf("%s: accepted, want an error", bad)
		}
	}
}

func TestParseAllow(t *testing.T) {
	if got := parseAllow(" , ,"); len(got) != 0 {
		t.Errorf("blank list gave %v", got)
	}
	if got := parseAllow("a@x.com, b@x.com"); !got["a@x.com"] || !got["b@x.com"] || len(got) != 2 {
		t.Errorf("list gave %v", got)
	}
}
