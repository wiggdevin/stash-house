// synth runs two synthetic loopback backends for the reach proof: an HTTP
// sentinel and a WebSocket echo. It holds no product data. It logs one
// "request" line per request, so a denial run can show that none arrived.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"

	"github.com/coder/websocket"
)

func main() {
	webAddr := flag.String("web", "127.0.0.1:5540", "HTTP sentinel address")
	syncAddr := flag.String("sync", "127.0.0.1:5541", "WebSocket echo address")
	flag.Parse()

	web := http.NewServeMux()
	web.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		log.Printf("request web %s", r.URL.Path)
		fmt.Fprintf(w, "reach-sentinel path=%s host=%s proto=%s tsheaders=%d\n",
			r.URL.Path, r.Host, r.Header.Get("X-Forwarded-Proto"), countPrefix(r.Header, "Tailscale-"))
	})
	echo := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		log.Printf("request sync %s", r.URL.Path)
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		ctx := context.Background()
		c.Write(ctx, websocket.MessageText, []byte("hello path="+r.URL.Path))
		for {
			typ, msg, err := c.Read(ctx)
			if err != nil {
				return
			}
			c.Write(ctx, typ, append([]byte("echo:"), msg...))
		}
	})
	go func() { log.Fatal(http.ListenAndServe(*syncAddr, echo)) }()
	log.Printf("synth: web %s, echo %s", *webAddr, *syncAddr)
	log.Fatal(http.ListenAndServe(*webAddr, web))
}

func countPrefix(h http.Header, prefix string) int {
	n := 0
	for name := range h {
		if len(name) >= len(prefix) && name[:len(prefix)] == prefix {
			n++
		}
	}
	return n
}
