// reach-gateway joins the tailnet as its own node (tsnet, in-process, no
// system daemon) and serves HTTPS on port 443 only. It proxies "/sync" to the
// sync backend and everything else to the web backend, both on loopback.
//
// It opens no other listener: a tsnet node refuses inbound connections to
// ports with no listener, so the host's other loopback services stay out of
// reach from the tailnet.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/feature/buildfeatures"
	"tailscale.com/tsnet"
)

// The gateway must be built with these tags. A default build also starts
// Tailscale's PeerAPI listener (a second port that this gateway's allow list
// does not cover) and the diagnostic log uploader.
const requiredTags = "ts_omit_peerapiserver,ts_omit_logtail"

func checkBuild() error {
	if buildfeatures.HasPeerAPIServer || buildfeatures.HasLogTail {
		return fmt.Errorf("built without the required tags; rebuild with -tags %s", requiredTags)
	}
	return nil
}

func main() {
	hostname := flag.String("hostname", "", "tailnet node name (required)")
	stateDir := flag.String("state-dir", "", "private state directory, mode 0700 (required)")
	webURL := flag.String("web", "", "web backend, for example http://127.0.0.1:5540 (required)")
	syncURL := flag.String("sync", "", "sync backend, for example http://127.0.0.1:5541 (required)")
	allow := flag.String("allow-login", "", "comma-separated tailnet login names whose untagged devices may connect (required)")
	udpPort := flag.Uint("udp-port", 0, "WireGuard UDP port (0 picks one)")
	flag.Parse()

	if err := checkBuild(); err != nil {
		log.Fatal(err)
	}
	if os.Geteuid() == 0 {
		log.Fatal("refusing to run as root")
	}
	if !nodeLabel.MatchString(*hostname) || *stateDir == "" || *webURL == "" || *syncURL == "" {
		flag.Usage()
		os.Exit(2)
	}
	if *udpPort > 65535 {
		log.Fatal("-udp-port must be 0 to 65535")
	}
	// No diagnostic upload to the vendor; the build also omits the uploader.
	os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true")
	if err := checkStateDir(*stateDir); err != nil {
		log.Fatalf("state dir: %v", err)
	}
	web, err := loopbackURL(*webURL)
	if err != nil {
		log.Fatalf("-web: %v", err)
	}
	sync, err := loopbackURL(*syncURL)
	if err != nil {
		log.Fatalf("-sync: %v", err)
	}
	allowed := parseAllow(*allow)
	if len(allowed) == 0 {
		log.Fatal("-allow-login needs at least one login name")
	}

	srv := &tsnet.Server{
		Hostname:  *hostname,
		Dir:       *stateDir,
		Port:      uint16(*udpPort),
		Ephemeral: false,
	}
	defer srv.Close()

	ln, err := srv.ListenTLS("tcp", ":443")
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	lc, err := srv.LocalClient()
	if err != nil {
		log.Fatalf("local client: %v", err)
	}

	hosts := map[string]bool{}
	for _, d := range srv.CertDomains() {
		hosts[strings.ToLower(d)] = true
	}
	if len(hosts) == 0 {
		log.Fatal("the node has no HTTPS certificate name")
	}
	whois := func(ctx context.Context, remote string) (*apitype.WhoIsResponse, error) { return lc.WhoIs(ctx, remote) }

	httpSrv := &http.Server{
		Handler:           handler(whois, allowed, hosts, web, sync),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
	go func() {
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer stop()
		<-ctx.Done()
		shut, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		httpSrv.Shutdown(shut)
	}()

	log.Printf("reach-gateway: serving https on :443 as node %q", *hostname)
	if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("serve: %v", err)
	}
}

type whoIsFunc func(ctx context.Context, remoteAddr string) (*apitype.WhoIsResponse, error)

var nodeLabel = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

func parseAllow(raw string) map[string]bool {
	allowed := map[string]bool{}
	for _, l := range strings.Split(raw, ",") {
		if l = strings.TrimSpace(l); l != "" {
			allowed[l] = true
		}
	}
	return allowed
}

// admitted reports whether the connecting tailnet peer may use the gateway:
// an untagged node whose owner's login is on the allow list. This admits a
// device, not a person; the app still does its own sign-in and membership.
func admitted(who *apitype.WhoIsResponse, err error, allowed map[string]bool) bool {
	if err != nil || who == nil || who.UserProfile == nil || who.Node == nil {
		return false
	}
	return !who.Node.IsTagged() && allowed[who.UserProfile.LoginName]
}

// syncPath maps a public "/sync" path to the backend path, or reports false
// when the request is not for sync. Ambiguous sync paths are refused (bad).
func syncPath(u *url.URL) (backend string, isSync, bad bool) {
	p := u.Path
	if p != "/sync" && !strings.HasPrefix(p, "/sync/") {
		return "", false, false
	}
	if u.RawPath != "" || strings.Contains(p, "//") || strings.Contains(p, "/./") || strings.Contains(p, "/../") || strings.HasSuffix(p, "/.") || strings.HasSuffix(p, "/..") {
		return "", true, true
	}
	if p = strings.TrimPrefix(p, "/sync"); p == "" {
		p = "/"
	}
	return p, true, false
}

// handler checks the Host, admits only the allowed tailnet logins, then
// proxies by path.
func handler(whois whoIsFunc, allowed, hosts map[string]bool, web, sync *url.URL) http.Handler {
	webProxy := proxyTo(web, false)
	syncProxy := proxyTo(sync, true)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !hosts[strings.ToLower(strings.TrimSuffix(r.Host, ":443"))] {
			http.Error(w, "misdirected request", http.StatusMisdirectedRequest)
			return
		}
		who, err := whois(r.Context(), r.RemoteAddr)
		if !admitted(who, err, allowed) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		_, isSync, bad := syncPath(r.URL)
		switch {
		case bad:
			http.Error(w, "bad request", http.StatusBadRequest)
		case isSync:
			syncProxy.ServeHTTP(w, r)
		default:
			webProxy.ServeHTTP(w, r)
		}
	})
}

// proxyTo forwards to a loopback backend. Rewrite mode drops inbound
// Forwarded and X-Forwarded-* headers; identity headers a client could forge
// are dropped here too, because the app takes identity from its own sign-in.
func proxyTo(target *url.URL, sync bool) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			for name := range pr.Out.Header {
				if strings.HasPrefix(strings.ToLower(name), "tailscale-") {
					pr.Out.Header.Del(name)
				}
			}
			if sync {
				p, _, _ := syncPath(pr.In.URL)
				pr.Out.URL.Path = p
				pr.Out.URL.RawPath = ""
			}
			pr.SetURL(target)
			pr.Out.Host = pr.In.Host
			pr.SetXForwarded()
		},
	}
}

func loopbackURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, errors.New("not a URL")
	}
	port, perr := strconv.Atoi(u.Port())
	if u.Scheme != "http" || perr != nil || port < 1 || port > 65535 || (u.Path != "" && u.Path != "/") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("must be http://127.0.0.1:<port>")
	}
	if ip := net.ParseIP(u.Hostname()); ip == nil || !ip.IsLoopback() {
		return nil, errors.New("not a loopback address")
	}
	u.Path = ""
	return u, nil
}

// checkStateDir requires a real directory (not a link) that this user owns,
// mode 0700, so the node key is private and no other identity is reused.
func checkStateDir(dir string) error {
	if !filepath.IsAbs(dir) {
		return errors.New("must be an absolute path")
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 || fi.Mode().Perm() != 0o700 {
		return errors.New("must be a real directory with mode 0700")
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); !ok || int(st.Uid) != os.Geteuid() {
		return errors.New("must be owned by the user running the gateway")
	}
	return nil
}
