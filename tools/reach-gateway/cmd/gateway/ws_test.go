package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"tailscale.com/client/tailscale/apitype"
)

// A WebSocket on /sync must upgrade through the gateway and reach the sync
// backend at the stripped path; a refused caller must get 403 and no upgrade.
func TestWebSocketThroughGateway(t *testing.T) {
	var syncRequests int
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		syncRequests++
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		c.Write(r.Context(), websocket.MessageText, []byte("hello path="+r.URL.Path))
	}))
	defer backend.Close()
	syncURL, _ := url.Parse(backend.URL)
	webURL, _ := url.Parse("http://127.0.0.1:1")

	who := owner("owner@example.com")
	whois := func(context.Context, string) (*apitype.WhoIsResponse, error) { return who, nil }
	front := httptest.NewServer(handler(whois, map[string]bool{"owner@example.com": true}, map[string]bool{testHost: true}, webURL, syncURL))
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
		t.Fatalf("status %d, message %q, err %v", resp.StatusCode, msg, err)
	}

	who = owner("guest@example.com")
	before := syncRequests
	_, resp, err = websocket.Dial(ctx, wsURL, &websocket.DialOptions{Host: testHost})
	if err == nil || resp == nil || resp.StatusCode != 403 {
		t.Fatalf("refused caller: err %v, response %v", err, resp)
	}
	if syncRequests != before {
		t.Fatal("a refused WebSocket handshake reached the sync backend")
	}
}
