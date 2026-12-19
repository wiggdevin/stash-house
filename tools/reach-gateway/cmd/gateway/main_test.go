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
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/tailcfg"
)

const testHost = "node.example.ts.net"

func owner(login string, tags ...string) *apitype.WhoIsResponse {
	return &apitype.WhoIsResponse{Node: &tailcfg.Node{Tags: tags}, UserProfile: &tailcfg.UserProfile{LoginName: login}}
}

func gateway(t *testing.T, who *apitype.WhoIsResponse, whoErr error) (*httptest.Server, *[]*http.Request, *[]*http.Request) {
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
	webHits, syncHits := new([]*http.Request), new([]*http.Request)
	whois := func(context.Context, string) (*apitype.WhoIsResponse, error) { return who, whoErr }
	front := httptest.NewServer(handler(whois, map[string]bool{"owner@example.com": true}, map[string]bool{testHost: true}, record(webHits), record(syncHits)))
	t.Cleanup(front.Close)
	return front, webHits, syncHits
}

func get(t *testing.T, front *httptest.Server, host, rawPath string) int {
	t.Helper()
	req, _ := http.NewRequest("GET", front.URL, nil)
	req.URL.Opaque, req.Host = rawPath, host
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
		path, backend, backendURL string
		status                    int
	}{
		{"/", "web", "/", 200}, {"/canvas/main", "web", "/canvas/main", 200}, {"/sync", "sync", "/", 200}, {"/sync/", "sync", "/", 200},
		{"/sync/room-1", "sync", "/room-1", 200}, {"/sync/a/b", "sync", "/a/b", 200}, {"/syncx", "web", "/syncx", 200}, {"/Sync", "web", "/Sync", 200},
		{"/%73ync", "", "", 400}, {"/%73ync/room", "", "", 400}, {"/sync//room", "", "", 400}, {"/sync/../admin", "", "", 400},
		{"/sync/./room", "", "", 400}, {"/sync/..", "", "", 400}, {"/sync/a%2Fb", "", "", 400}, {"/sync/%2e%2e/admin", "", "", 400},
	} {
		front, webHits, syncHits := gateway(t, owner("owner@example.com"), nil)
		if got := get(t, front, testHost, tc.path); got != tc.status {
			t.Errorf("%s: status %d, want %d", tc.path, got, tc.status)
		}
		hits, other := *webHits, *syncHits
		if tc.backend == "sync" {
			hits, other = *syncHits, *webHits
		}
		if tc.backend == "" {
			if len(*webHits)+len(*syncHits) != 0 {
				t.Errorf("%s: reached backend, want none", tc.path)
			}
			continue
		}
		if len(other) != 0 || len(hits) != 1 {
			t.Errorf("%s: hits %d/%d, want 1/0", tc.path, len(hits), len(other))
			continue
		}
		r := hits[0]
		if r.URL.EscapedPath() != tc.backendURL || r.Header.Get("Tailscale-User-Login") != "" || r.Header.Get("X-Forwarded-For") == "" || r.Header.Get("X-Forwarded-For") == "203.0.113.9" || r.Host != testHost {
			t.Errorf("%s: bad forwarded request path=%q ts=%q xff=%q host=%q", tc.path, r.URL.EscapedPath(), r.Header.Get("Tailscale-User-Login"), r.Header.Get("X-Forwarded-For"), r.Host)
		}
	}
}

func TestDeniedAndHostWithPort(t *testing.T) {
	for _, tc := range []struct {
		name   string
		who    *apitype.WhoIsResponse
		err    error
		host   string
		status int
	}{
		{"lookup error", nil, errors.New("no such peer"), testHost, 403}, {"nil", nil, nil, testHost, 403},
		{"no profile", &apitype.WhoIsResponse{Node: &tailcfg.Node{}}, nil, testHost, 403},
		{"no node", &apitype.WhoIsResponse{UserProfile: &tailcfg.UserProfile{LoginName: "owner@example.com"}}, nil, testHost, 403},
		{"other login", owner("guest@example.com"), nil, testHost, 403}, {"tagged", owner("owner@example.com", "tag:server"), nil, testHost, 403},
		{"wrong host", owner("owner@example.com"), nil, "evil.example.com", 421}, {"ip host", owner("owner@example.com"), nil, "100.64.0.9", 421},
	} {
		for _, path := range []string{"/", "/sync"} {
			front, webHits, syncHits := gateway(t, tc.who, tc.err)
			if got := get(t, front, tc.host, path); got != tc.status || len(*webHits)+len(*syncHits) != 0 {
				t.Errorf("%s %s: status %d (want %d), hits %d", tc.name, path, got, tc.status, len(*webHits)+len(*syncHits))
			}
		}
	}
	front, webHits, _ := gateway(t, owner("owner@example.com"), nil)
	if got := get(t, front, "Node.Example.ts.net:443", "/"); got != 200 || len(*webHits) != 1 {
		t.Errorf("host with :443: status %d, %d hits", got, len(*webHits))
	}
}

func TestConfigHelpers(t *testing.T) {
	for _, ok := range []string{"http://127.0.0.1:5540", "http://[::1]:5540/"} {
		if _, err := loopbackURL(ok); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	for _, bad := range []string{
		"http://10.0.0.5:5540", "https://127.0.0.1:5540", "http://127.0.0.1", "http://localhost:5540", "http://127.0.0.1:5540/x",
		"http://user@127.0.0.1:5540", "http://127.0.0.1:5540?a=1", "http://127.0.0.1:5540#f", "http://127.0.0.1:0", "http://127.0.0.1:70000",
	} {
		if _, err := loopbackURL(bad); err == nil {
			t.Errorf("%s: accepted", bad)
		}
	}
	base := t.TempDir()
	good, open, link, file := filepath.Join(base, "good"), filepath.Join(base, "open"), filepath.Join(base, "link"), filepath.Join(base, "file")
	os.Mkdir(good, 0o700)
	os.Mkdir(open, 0o755)
	os.Symlink(good, link)
	os.WriteFile(file, nil, 0o600)
	if err := checkStateDir(good); err != nil {
		t.Errorf("good dir: %v", err)
	}
	for _, bad := range []string{open, link, file, filepath.Join(base, "missing"), "relative/dir"} {
		if err := checkStateDir(bad); err == nil {
			t.Errorf("%s: accepted", bad)
		}
	}
	if got := parseAllow(" , ,"); len(got) != 0 {
		t.Errorf("blank list: %v", got)
	}
	if got := parseAllow("a@x.com, b@x.com"); !got["a@x.com"] || !got["b@x.com"] || len(got) != 2 {
		t.Errorf("list: %v", got)
	}
}

func TestWebSocketThroughGateway(t *testing.T) {
	var syncRequests int
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		syncRequests++
		if c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true}); err == nil {
			defer c.CloseNow()
			c.Write(r.Context(), websocket.MessageText, []byte("hello path="+r.URL.Path))
		}
	}))
	defer backend.Close()
	syncURL, _ := url.Parse(backend.URL)
	webURL, _ := url.Parse("http://127.0.0.1:1")
	who := owner("owner@example.com")
	front := httptest.NewServer(handler(func(context.Context, string) (*apitype.WhoIsResponse, error) { return who, nil }, map[string]bool{"owner@example.com": true}, map[string]bool{testHost: true}, webURL, syncURL))
	defer front.Close()
	wsURL := "ws" + strings.TrimPrefix(front.URL, "http") + "/sync/room-1"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, resp, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{Host: testHost})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	_, msg, err := c.Read(ctx)
	c.CloseNow()
	if resp.StatusCode != 101 || err != nil || string(msg) != "hello path=/room-1" {
		t.Fatalf("status %d, msg %q, err %v", resp.StatusCode, msg, err)
	}
	who = owner("guest@example.com")
	before := syncRequests
	if _, resp, err = websocket.Dial(ctx, wsURL, &websocket.DialOptions{Host: testHost}); err == nil || resp == nil || resp.StatusCode != 403 || syncRequests != before {
		t.Fatalf("refused caller: err %v, resp %v, hits %d->%d", err, resp, before, syncRequests)
	}
}
