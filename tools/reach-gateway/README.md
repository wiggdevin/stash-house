# reach-gateway

A small tsnet node that puts one Stash House tier on the tailnet over HTTPS (TCP 443) and nothing else.
`/sync` goes to the sync server, every other path to the web server, both on loopback.
Design and audit: `docs/plans/2026-12-08-wave4-reach-audit.md`, `docs/plans/2026-12-08-wave4-gateway-audit.md`.

## Build

The tags are required. A build without them refuses to start: it would also run Tailscale's PeerAPI
listener (a port the allow list does not cover) and the diagnostic log uploader.

```sh
cd tools/reach-gateway
go test ./...
go build -mod=readonly -trimpath -tags ts_omit_peerapiserver,ts_omit_logtail -o bin/reach-gateway ./cmd/gateway
go version -m bin/reach-gateway | grep -- -tags     # must show both tags
go build -mod=readonly -trimpath -o bin/reach-synth ./cmd/synth    # synthetic backends for the proof
go build -mod=readonly -trimpath -o bin/reach-probe ./cmd/probe    # WebSocket check, run on a second device
```

## Run

As a regular user (never root), in the foreground, with a fresh private state folder. The first start prints
a login link: open it only in the owner's browser.

```sh
umask 077; mkdir -m 700 -p "$HOME/.local/share/stash-house-v2/reach/<node>"
bin/reach-gateway -hostname <node> -state-dir "$HOME/.local/share/stash-house-v2/reach/<node>" \
  -web http://127.0.0.1:<web port> -sync http://127.0.0.1:<sync port> -allow-login <owner-login>
```

## What it checks

- The request's `Host` is the node's own certificate name (else 421).
- The caller is an untagged device whose tailnet owner login is on `-allow-login` (else 403). This admits a
  device, not a person. The app's own sign-in and membership decide who the person is.
- A `/sync` path with an encoded character, `//` or a dot segment is refused (400).
- Every `Tailscale-*` request header is removed before the backend sees the request.

## Not done yet (needed before a team uses it)

Request and body limits, connection draining on stop, admission by verified user ID, and an `Origin`
check for the sync socket (that one belongs to the sync server's auth hook).
