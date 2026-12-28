package main

import (
	"io"
	"net"
	"net/netip"
	"testing"

	"tailscale.com/ipn/ipnstate"
)

func TestTargetForPort(t *testing.T) {
	spec := serveSpec{
		active: true,
		page:   8799,
		gate:   "/tmp/gate.sock",
		agent:  "/tmp/agent.sock",
		https:  true,
	}
	if got := targetForPort(spec, 80); got != "127.0.0.1:8799" {
		t.Fatalf("port 80: got %q", got)
	}
	if got := targetForPort(spec, 443); got != "127.0.0.1:8799" {
		t.Fatalf("port 443: got %q", got)
	}
	if got := targetForPort(spec, 81); got != "/tmp/gate.sock" {
		t.Fatalf("port 81: got %q", got)
	}
	if got := targetForPort(spec, 82); got != "/tmp/agent.sock" {
		t.Fatalf("port 82: got %q", got)
	}
	if got := targetForPort(spec, 999); got != "" {
		t.Fatalf("port 999: got %q", got)
	}
}

func TestBuildStateEvent(t *testing.T) {
	ip4 := netip.MustParseAddr("100.64.1.2")
	ip6 := netip.MustParseAddr("fd7a:115c:a1e0::1")
	st := &ipnstate.Status{
		BackendState: "Running",
		AuthURL:      "https://login.tailscale.com/a/ignored-when-running",
		TailscaleIPs: []netip.Addr{ip4, ip6},
		Self: &ipnstate.PeerStatus{
			DNSName:      "pi-box.tail123.ts.net.",
			TailscaleIPs: []netip.Addr{ip4, ip6},
		},
		CertDomains: []string{"pi-box.tail123.ts.net"},
		CurrentTailnet: &ipnstate.TailnetStatus{
			Name:            "example.ts.net",
			MagicDNSEnabled: true,
		},
	}
	ev := buildStateEvent(st, "https://login.tailscale.com/a/stale")
	if ev.State != "Running" {
		t.Fatalf("state: %q", ev.State)
	}
	if ev.AuthURL != "" {
		t.Fatalf("expected empty AuthURL when Running, got %q", ev.AuthURL)
	}
	if ev.DNSName != "pi-box.tail123.ts.net" {
		t.Fatalf("dnsName: %q", ev.DNSName)
	}
	if ev.IPv4 != "100.64.1.2" || ev.IPv6 != "fd7a:115c:a1e0::1" {
		t.Fatalf("ips: %q %q", ev.IPv4, ev.IPv6)
	}
	if !ev.MagicDNS || ev.Tailnet != "example.ts.net" {
		t.Fatalf("tailnet: %+v", ev)
	}

	needsLogin := &ipnstate.Status{BackendState: "NeedsLogin"}
	ev2 := buildStateEvent(needsLogin, "https://login.tailscale.com/a/abc")
	if ev2.AuthURL != "https://login.tailscale.com/a/abc" {
		t.Fatalf("needsLogin authUrl: %q", ev2.AuthURL)
	}
}

func TestPipeConns(t *testing.T) {
	a1, a2 := net.Pipe()
	b1, b2 := net.Pipe()
	defer a1.Close()
	defer b2.Close()

	done := make(chan struct{})
	go func() {
		defer close(done)
		pipeConns(a2, b1)
		_ = a2.Close()
		_ = b1.Close()
	}()

	go func() {
		_, _ = a1.Write([]byte("hello"))
		_ = a1.Close()
	}()
	got, err := io.ReadAll(b2)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(got) != "hello" {
		t.Fatalf("got %q, want hello", string(got))
	}
	_ = b2.Close()
	<-done
}
