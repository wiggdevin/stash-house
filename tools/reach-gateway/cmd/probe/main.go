// probe checks the gateway's WebSocket path from another device.
//
//	probe -url wss://host/sync -hello-path /        expects 101, the exact hello and the echo
//	probe -url wss://host/sync -expect-status 403   expects the handshake refused with that status
//
// The TLS certificate is always verified. Any other result is a failure.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/coder/websocket"
)

func fail(format string, a ...any) {
	fmt.Printf("FAIL "+format+"\n", a...)
	os.Exit(1)
}

func main() {
	url := flag.String("url", "", "wss:// address to dial (required)")
	helloPath := flag.String("hello-path", "", "backend path the server's hello must name")
	expectStatus := flag.Int("expect-status", 101, "HTTP status the handshake must return")
	flag.Parse()
	if *url == "" || (*expectStatus == 101) == (*helloPath == "") {
		fmt.Println("usage: probe -url wss://host/sync (-hello-path /path | -expect-status 403)")
		os.Exit(2)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	c, resp, err := websocket.Dial(ctx, *url, nil)
	if resp == nil || resp.TLS == nil {
		fail("no HTTPS response (inconclusive): %v", err)
	}
	if resp.StatusCode != *expectStatus {
		fail("status %d, want %d: %v", resp.StatusCode, *expectStatus, err)
	}
	if *expectStatus != 101 {
		fmt.Printf("OK refused status=%d proto=%s cert=%q\n", resp.StatusCode, resp.Proto, resp.TLS.ServerName)
		return
	}
	if err != nil {
		fail("dial: %v", err)
	}
	defer c.CloseNow()
	_, hello, err := c.Read(ctx)
	if want := "hello path=" + *helloPath; err != nil || string(hello) != want {
		fail("hello was %q (%v), want %q", hello, err, want)
	}
	if err := c.Write(ctx, websocket.MessageText, []byte("ping-from-probe")); err != nil {
		fail("write: %v", err)
	}
	_, echo, err := c.Read(ctx)
	if err != nil || string(echo) != "echo:ping-from-probe" {
		fail("echo was %q (%v)", echo, err)
	}
	fmt.Printf("OK status=%d proto=%s cert=%q hello=%q echo=%q\n", resp.StatusCode, resp.Proto, resp.TLS.ServerName, hello, echo)
	c.Close(websocket.StatusNormalClosure, "")
}
