// reach-gateway joins the tailnet via tsnet and serves HTTPS on :443 only,
// proxying "/sync" to the sync backend and all other paths to the web backend.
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

const requiredTags = "ts_omit_peerapiserver,ts_omit_logtail"

type whoIsFunc func(ctx context.Context, remoteAddr string) (*apitype.WhoIsResponse, error)

var nodeLabel = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

func must[T any](v T, err error) T {
	if err != nil {
		log.Fatal(err)
	}
	return v
}

func checkBuild() error {
	if buildfeatures.HasPeerAPIServer || buildfeatures.HasLogTail {
		return fmt.Errorf("built without the required tags; rebuild with -tags %s", requiredTags)
	}
	return nil
}

func main() {
	hostname := flag.String("hostname", "", "tailnet node name (required)")
	stateDir := flag.String("state-dir", "", "private state directory, mode 0700 (required)")
	webURL := flag.String("web", "", "web backend, e.g. http://127.0.0.1:5540 (required)")
	syncURL := flag.String("sync", "", "sync backend, e.g. http://127.0.0.1:5541 (required)")
	allow := flag.String("allow-login", "", "comma-separated allowed tailnet login names (required)")
	udpPort := flag.Uint("udp-port", 0, "WireGuard UDP port (0 picks one)")
	flag.Parse()

	must(0, checkBuild())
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
	os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true")
	must(0, checkStateDir(*stateDir))
	web, sync := must(loopbackURL(*webURL)), must(loopbackURL(*syncURL))
	allowed := parseAllow(*allow)
	if len(allowed) == 0 {
		log.Fatal("-allow-login needs at least one login name")
	}

	srv := &tsnet.Server{Hostname: *hostname, Dir: *stateDir, Port: uint16(*udpPort)}
	defer srv.Close()
	ln, lc := must(srv.ListenTLS("tcp", ":443")), must(srv.LocalClient())

	hosts := map[string]bool{}
	for _, d := range srv.CertDomains() {
		hosts[strings.ToLower(d)] = true
	}
	if len(hosts) == 0 {
		log.Fatal("the node has no HTTPS certificate name")
	}
	httpSrv := &http.Server{Handler: handler(lc.WhoIs, allowed, hosts, web, sync), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}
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

func parseAllow(raw string) map[string]bool {
	allowed := map[string]bool{}
	for _, l := range strings.Split(raw, ",") {
		if l = strings.TrimSpace(l); l != "" {
			allowed[l] = true
		}
	}
	return allowed
}

func admitted(who *apitype.WhoIsResponse, err error, allowed map[string]bool) bool {
	return err == nil && who != nil && who.UserProfile != nil && who.Node != nil && !who.Node.IsTagged() && allowed[who.UserProfile.LoginName]
}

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

func handler(whois whoIsFunc, allowed, hosts map[string]bool, web, sync *url.URL) http.Handler {
	webProxy, syncProxy := proxyTo(web, false), proxyTo(sync, true)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !hosts[strings.ToLower(strings.TrimSuffix(r.Host, ":443"))] {
			http.Error(w, "misdirected request", http.StatusMisdirectedRequest)
			return
		}
		if who, err := whois(r.Context(), r.RemoteAddr); !admitted(who, err, allowed) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		switch _, isSync, bad := syncPath(r.URL); {
		case bad:
			http.Error(w, "bad request", http.StatusBadRequest)
		case isSync:
			syncProxy.ServeHTTP(w, r)
		default:
			webProxy.ServeHTTP(w, r)
		}
	})
}

func proxyTo(target *url.URL, sync bool) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{Rewrite: func(pr *httputil.ProxyRequest) {
		for name := range pr.Out.Header {
			if strings.HasPrefix(strings.ToLower(name), "tailscale-") {
				pr.Out.Header.Del(name)
			}
		}
		if sync {
			pr.Out.URL.Path, _, _ = syncPath(pr.In.URL)
			pr.Out.URL.RawPath = ""
		}
		pr.SetURL(target)
		pr.Out.Host = pr.In.Host
		pr.SetXForwarded()
	}}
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
