// always-on-ts: embedded Tailscale (tsnet) helper for the pi-roam-always-on plugin.
//
// Runs one userspace tsnet.Server node per process and speaks newline-delimited JSON
// over stdin (commands) and stdout (events). Exits cleanly when stdin closes.
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/hostinfo"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

var version = "0.1.0"

// --- Wire protocol (stdin commands & stdout events) ---

type Command struct {
	Cmd          string        `json:"cmd"`
	Page         int           `json:"page,omitempty"`
	Gate         string        `json:"gate,omitempty"`
	Agent        string        `json:"agent,omitempty"`
	HTTPS        bool          `json:"https,omitempty"`
	AllowedPeers []string      `json:"allowedPeers,omitempty"`
	ID           string        `json:"id,omitempty"`
	Target       string        `json:"target,omitempty"`
	Ports        []PortMapping `json:"ports,omitempty"`
}

type PortMapping struct {
	Local  int `json:"local"`
	Remote int `json:"remote"`
}

type StateEvent struct {
	Event       string   `json:"event"`
	State       string   `json:"state"`
	AuthURL     string   `json:"authUrl,omitempty"`
	DNSName     string   `json:"dnsName,omitempty"`
	IPv4        string   `json:"ipv4,omitempty"`
	IPv6        string   `json:"ipv6,omitempty"`
	CertDomains []string `json:"certDomains,omitempty"`
	Tailnet     string   `json:"tailnet,omitempty"`
	NodeKey     string   `json:"nodeKey,omitempty"`
	MagicDNS    bool     `json:"magicDns,omitempty"`
}

type ServeEvent struct {
	Event     string `json:"event"`
	HTTPSURL  string `json:"httpsUrl,omitempty"`
	HTTPSNote string `json:"httpsNote,omitempty"`
	Ports     []int  `json:"ports"`
	Error     string `json:"error,omitempty"`
}

type ForwardEvent struct {
	Event string `json:"event"`
	ID    string `json:"id"`
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

type LogoutEvent struct {
	Event string `json:"event"`
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

type ErrorEvent struct {
	Event   string `json:"event"`
	Message string `json:"message"`
}

type emitter struct {
	mu  sync.Mutex
	out io.Writer
}

func (e *emitter) send(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	_, _ = e.out.Write(append(b, '\n'))
}

// --- Serve manager (tailnet ports 80, 81, 82, 443) ---

type serveSpec struct {
	active       bool
	page         int
	gate         string
	agent        string
	https        bool
	allowedPeers map[string]bool
}

type activeListener struct {
	ln     net.Listener
	cancel context.CancelFunc
}

type peerConn struct {
	peer string
	conn net.Conn
}

type serveManager struct {
	srv *tsnet.Server
	lc  *local.Client
	em  *emitter

	mu          sync.Mutex
	spec        serveSpec
	running     bool
	certDomains []string
	listeners   map[int]*activeListener
	conns       map[net.Conn]string // conn -> peer nodeKey (empty for port 443)
}

func newServeManager(srv *tsnet.Server, lc *local.Client, em *emitter) *serveManager {
	return &serveManager{
		srv:       srv,
		lc:        lc,
		em:        em,
		listeners: make(map[int]*activeListener),
		conns:     make(map[net.Conn]string),
	}
}

func (m *serveManager) onStatus(running bool, certDomains []string) {
	m.mu.Lock()
	changed := m.running != running || !equalStrings(m.certDomains, certDomains)
	m.running = running
	m.certDomains = append([]string(nil), certDomains...)
	active := m.spec.active
	m.mu.Unlock()
	if changed && active {
		m.reconcile()
	}
}

func (m *serveManager) set(spec serveSpec) {
	m.mu.Lock()
	m.spec = spec
	// Immediately drop open peer-restricted connections whose peer was revoked.
	for c, peer := range m.conns {
		if peer != "" && (!spec.active || !spec.allowedPeers[peer]) {
			_ = c.Close()
		}
	}
	m.mu.Unlock()
	m.reconcile()
}

func (m *serveManager) stopAll() {
	m.mu.Lock()
	m.spec = serveSpec{}
	lns := m.listeners
	m.listeners = make(map[int]*activeListener)
	conns := m.conns
	m.conns = make(map[net.Conn]string)
	m.mu.Unlock()

	for _, al := range lns {
		al.cancel()
		_ = al.ln.Close()
	}
	for c := range conns {
		_ = c.Close()
	}
}

func (m *serveManager) reconcile() {
	m.mu.Lock()
	spec := m.spec
	running := m.running
	certs := append([]string(nil), m.certDomains...)
	m.mu.Unlock()

	want := make(map[int]bool)
	var httpsURL, httpsNote string
	if spec.active && running {
		hasPeers := len(spec.allowedPeers) > 0
		if hasPeers && spec.page > 0 {
			want[80] = true
		}
		if hasPeers && spec.gate != "" {
			want[81] = true
		}
		if hasPeers && spec.agent != "" {
			want[82] = true
		}
		if spec.https && spec.page > 0 {
			if len(certs) > 0 {
				want[443] = true
				httpsURL = "https://" + strings.TrimSuffix(certs[0], ".")
			} else {
				httpsNote = "Enable MagicDNS and HTTPS in your Tailscale admin console for direct https:// access."
			}
		}
	}

	// Close listeners no longer wanted.
	m.mu.Lock()
	var toClose []*activeListener
	for port, al := range m.listeners {
		if !want[port] {
			toClose = append(toClose, al)
			delete(m.listeners, port)
		}
	}
	if !want[443] {
		for c, peer := range m.conns {
			if peer == "" {
				_ = c.Close()
			}
		}
	}
	m.mu.Unlock()
	for _, al := range toClose {
		al.cancel()
		_ = al.ln.Close()
	}

	// Open wanted listeners that aren't open yet.
	var firstErr string
	for _, port := range []int{80, 81, 82, 443} {
		if !want[port] {
			continue
		}
		m.mu.Lock()
		_, exists := m.listeners[port]
		m.mu.Unlock()
		if exists {
			continue
		}
		ln, err := m.openListener(port)
		if err != nil {
			if firstErr == "" {
				firstErr = fmt.Sprintf("port %d: %v", port, err)
			}
			if port == 443 {
				httpsURL = ""
				httpsNote = err.Error()
			}
			continue
		}
		lctx, lcancel := context.WithCancel(context.Background())
		m.mu.Lock()
		// Re-check active in case stopAll ran concurrently.
		if !m.spec.active {
			m.mu.Unlock()
			lcancel()
			_ = ln.Close()
			return
		}
		m.listeners[port] = &activeListener{ln: ln, cancel: lcancel}
		m.mu.Unlock()
		go m.acceptLoop(lctx, port, ln)
	}

	m.mu.Lock()
	ports := make([]int, 0, len(m.listeners))
	for p := range m.listeners {
		ports = append(ports, p)
	}
	m.mu.Unlock()
	sort.Ints(ports)

	m.em.send(ServeEvent{
		Event:     "serve",
		HTTPSURL:  httpsURL,
		HTTPSNote: httpsNote,
		Ports:     ports,
		Error:     firstErr,
	})
}

func (m *serveManager) openListener(port int) (net.Listener, error) {
	ln, err := m.srv.Listen("tcp", fmt.Sprintf(":%d", port))
	if err != nil {
		return nil, err
	}
	if port == 443 {
		// Force HTTP/1.1 ALPN so raw TCP forwarding to Pi Roam's HTTP/1.1 + WebSocket server works seamlessly.
		tlsCfg := &tls.Config{
			GetCertificate: m.lc.GetCertificate,
			NextProtos:     []string{"http/1.1"},
		}
		return tls.NewListener(ln, tlsCfg), nil
	}
	return ln, nil
}

func (m *serveManager) acceptLoop(ctx context.Context, port int, ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return
			}
			fmt.Fprintf(os.Stderr, "always-on-ts: accept :%d: %v\n", port, err)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go m.handleConn(ctx, port, conn)
	}
}

func (m *serveManager) handleConn(ctx context.Context, port int, conn net.Conn) {
	defer conn.Close()

	var peerKey string
	if port != 443 {
		wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		who, err := m.lc.WhoIs(wctx, conn.RemoteAddr().String())
		cancel()
		if err != nil || who == nil || who.Node == nil {
			return
		}
		peerKey = who.Node.Key.String()
	}

	m.mu.Lock()
	spec := m.spec
	allowed := spec.active && (port == 443 || spec.allowedPeers[peerKey])
	target := targetForPort(spec, port)
	if allowed && target != "" {
		m.conns[conn] = peerKey
	}
	m.mu.Unlock()

	if !allowed || target == "" {
		return
	}
	defer func() {
		m.mu.Lock()
		delete(m.conns, conn)
		m.mu.Unlock()
	}()

	network := "tcp"
	if strings.HasPrefix(target, "/") {
		network = "unix"
	}
	d := net.Dialer{Timeout: 10 * time.Second}
	back, err := d.DialContext(ctx, network, target)
	if err != nil {
		return
	}
	defer back.Close()

	pipeConns(conn, back)
}

func targetForPort(spec serveSpec, port int) string {
	switch port {
	case 80, 443:
		if spec.page <= 0 {
			return ""
		}
		return fmt.Sprintf("127.0.0.1:%d", spec.page)
	case 81:
		return spec.gate
	case 82:
		return spec.agent
	default:
		return ""
	}
}

// --- Forward manager (client side: loopback -> remote tailnet ports) ---

type forwardGroup struct {
	cancel    context.CancelFunc
	listeners []net.Listener
	mu        sync.Mutex
	conns     map[net.Conn]struct{}
}

func (g *forwardGroup) close() {
	g.cancel()
	for _, ln := range g.listeners {
		_ = ln.Close()
	}
	g.mu.Lock()
	conns := g.conns
	g.conns = nil
	g.mu.Unlock()
	for c := range conns {
		_ = c.Close()
	}
}

type forwardManager struct {
	srv    *tsnet.Server
	em     *emitter
	mu     sync.Mutex
	groups map[string]*forwardGroup
}

func newForwardManager(srv *tsnet.Server, em *emitter) *forwardManager {
	return &forwardManager{
		srv:    srv,
		em:     em,
		groups: make(map[string]*forwardGroup),
	}
}

func (m *forwardManager) open(id, target string, ports []PortMapping) {
	if id == "" || target == "" || len(ports) == 0 {
		m.em.send(ForwardEvent{Event: "forward", ID: id, OK: false, Error: "invalid forward arguments"})
		return
	}
	m.close(id)

	gctx, gcancel := context.WithCancel(context.Background())
	group := &forwardGroup{
		cancel: gcancel,
		conns:  make(map[net.Conn]struct{}),
	}

	for _, pm := range ports {
		if pm.Local < 1 || pm.Local > 65535 || pm.Remote < 1 || pm.Remote > 65535 {
			group.close()
			m.em.send(ForwardEvent{Event: "forward", ID: id, OK: false, Error: "port out of range"})
			return
		}
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", pm.Local))
		if err != nil {
			group.close()
			m.em.send(ForwardEvent{Event: "forward", ID: id, OK: false, Error: err.Error()})
			return
		}
		group.listeners = append(group.listeners, ln)
		remoteAddr := net.JoinHostPort(target, strconv.Itoa(pm.Remote))
		go m.acceptForward(gctx, group, ln, remoteAddr)
	}

	m.mu.Lock()
	m.groups[id] = group
	m.mu.Unlock()

	m.em.send(ForwardEvent{Event: "forward", ID: id, OK: true})
}

func (m *forwardManager) close(id string) {
	m.mu.Lock()
	g, ok := m.groups[id]
	if ok {
		delete(m.groups, id)
	}
	m.mu.Unlock()
	if ok {
		g.close()
	}
}

func (m *forwardManager) closeAll() {
	m.mu.Lock()
	groups := m.groups
	m.groups = make(map[string]*forwardGroup)
	m.mu.Unlock()
	for _, g := range groups {
		g.close()
	}
}

func (m *forwardManager) acceptForward(ctx context.Context, group *forwardGroup, ln net.Listener, remoteAddr string) {
	for {
		localConn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return
			}
			time.Sleep(50 * time.Millisecond)
			continue
		}
		go func(c net.Conn) {
			defer c.Close()
			group.mu.Lock()
			if group.conns == nil {
				group.mu.Unlock()
				return
			}
			group.conns[c] = struct{}{}
			group.mu.Unlock()
			defer func() {
				group.mu.Lock()
				delete(group.conns, c)
				group.mu.Unlock()
			}()

			dctx, cancel := context.WithTimeout(ctx, 15*time.Second)
			remoteConn, err := m.srv.Dial(dctx, "tcp", remoteAddr)
			cancel()
			if err != nil {
				return
			}
			defer remoteConn.Close()
			pipeConns(c, remoteConn)
		}(localConn)
	}
}

// --- Bidirectional TCP/Unix copy with half-close ---

type closeWriter interface {
	CloseWrite() error
}

func pipeConns(a, b net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	copyOne := func(dst, src net.Conn) {
		defer wg.Done()
		_, _ = io.Copy(dst, src)
		if cw, ok := dst.(closeWriter); ok {
			_ = cw.CloseWrite()
		} else {
			_ = dst.Close()
		}
	}
	go copyOne(a, b)
	go copyOne(b, a)
	wg.Wait()
}

// --- State watcher ---

func buildStateEvent(st *ipnstate.Status, authURL string) StateEvent {
	ev := StateEvent{
		Event: "state",
		State: st.BackendState,
	}
	if st.BackendState != "Running" {
		if st.AuthURL != "" {
			ev.AuthURL = st.AuthURL
		} else if authURL != "" {
			ev.AuthURL = authURL
		}
	}
	if st.Self != nil {
		if st.CurrentTailnet != nil && st.CurrentTailnet.MagicDNSEnabled {
			ev.DNSName = strings.TrimSuffix(st.Self.DNSName, ".")
		}
		if !st.Self.PublicKey.IsZero() {
			ev.NodeKey = st.Self.PublicKey.String()
		}
		for _, ip := range st.Self.TailscaleIPs {
			if ip.Is4() && ev.IPv4 == "" {
				ev.IPv4 = ip.String()
			} else if ip.Is6() && ev.IPv6 == "" {
				ev.IPv6 = ip.String()
			}
		}
	}
	for _, ip := range st.TailscaleIPs {
		if ip.Is4() && ev.IPv4 == "" {
			ev.IPv4 = ip.String()
		} else if ip.Is6() && ev.IPv6 == "" {
			ev.IPv6 = ip.String()
		}
	}
	if len(st.CertDomains) > 0 {
		ev.CertDomains = append([]string(nil), st.CertDomains...)
		sort.Strings(ev.CertDomains)
	}
	if st.CurrentTailnet != nil {
		ev.Tailnet = st.CurrentTailnet.Name
		ev.MagicDNS = st.CurrentTailnet.MagicDNSEnabled
	}
	return ev
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func watchState(
	ctx context.Context,
	lc *local.Client,
	hasAuthKey bool,
	serve *serveManager,
	em *emitter,
) {
	var lastJSON string
	var lastAuthURL string
	loginTriggered := false

	publish := func() {
		sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		st, err := lc.StatusWithoutPeers(sctx)
		cancel()
		if err != nil {
			return
		}
		if st.BackendState == "Running" {
			lastAuthURL = ""
			loginTriggered = false
		} else if st.AuthURL != "" {
			lastAuthURL = st.AuthURL
		}
		if st.BackendState == "NeedsLogin" && lastAuthURL == "" && !hasAuthKey && !loginTriggered {
			loginTriggered = true
			go func() {
				lctx, lcancel := context.WithTimeout(ctx, 10*time.Second)
				defer lcancel()
				_ = lc.StartLoginInteractive(lctx)
			}()
		}
		serve.onStatus(st.BackendState == "Running", st.CertDomains)
		ev := buildStateEvent(st, lastAuthURL)
		raw, err := json.Marshal(ev)
		if err != nil {
			return
		}
		s := string(raw)
		if s != lastJSON {
			lastJSON = s
			em.send(ev)
		}
	}

	publish()

	for ctx.Err() == nil {
		watcher, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			time.Sleep(500 * time.Millisecond)
			continue
		}
		for {
			n, err := watcher.Next()
			if err != nil {
				_ = watcher.Close()
				break
			}
			if n.BrowseToURL != nil && *n.BrowseToURL != "" {
				lastAuthURL = *n.BrowseToURL
			}
			if n.State != nil && *n.State != ipn.NeedsLogin {
				loginTriggered = false
			}
			if n.State != nil || n.BrowseToURL != nil || n.SelfChange != nil || n.LoginFinished != nil {
				publish()
			}
		}
		if ctx.Err() != nil {
			return
		}
		time.Sleep(500 * time.Millisecond)
	}
}

func main() {
	dir := flag.String("dir", "", "state directory for tsnet")
	hostname := flag.String("hostname", "", "requested Tailscale hostname")
	controlURL := flag.String("control-url", "", "optional custom Tailscale control server URL")
	ephemeral := flag.Bool("ephemeral", false, "register as an ephemeral Tailscale node")
	verbose := flag.Bool("verbose", false, "write tsnet logs to stderr")
	showVersion := flag.Bool("version", false, "print version and exit")
	flag.Parse()

	if *showVersion {
		fmt.Println(version)
		return
	}
	if *dir == "" {
		fmt.Fprintln(os.Stderr, "always-on-ts: --dir is required")
		os.Exit(2)
	}

	if err := os.MkdirAll(*dir, 0o700); err != nil {
		fmt.Fprintf(os.Stderr, "always-on-ts: mkdir %s: %v\n", *dir, err)
		os.Exit(1)
	}

	hostinfo.SetApp("pi-roam-always-on")
	authKey := os.Getenv("ALWAYS_ON_TS_AUTHKEY")

	logf := logger.Discard
	if *verbose {
		logf = func(format string, args ...any) {
			fmt.Fprintf(os.Stderr, "tsnet: "+format+"\n", args...)
		}
	}

	srv := &tsnet.Server{
		Dir:        *dir,
		Hostname:   *hostname,
		ControlURL: *controlURL,
		AuthKey:    authKey,
		Ephemeral:  *ephemeral,
		Logf:       logf,
		UserLogf:   logger.Discard,
	}

	em := &emitter{out: os.Stdout}

	if err := srv.Start(); err != nil {
		em.send(ErrorEvent{Event: "error", Message: fmt.Sprintf("tsnet start failed: %v", err)})
		os.Exit(1)
	}
	lc, err := srv.LocalClient()
	if err != nil {
		_ = srv.Close()
		em.send(ErrorEvent{Event: "error", Message: fmt.Sprintf("local client failed: %v", err)})
		os.Exit(1)
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	serve := newServeManager(srv, lc, em)
	fwd := newForwardManager(srv, em)

	go watchState(ctx, lc, authKey != "", serve, em)

	// Read newline-delimited JSON commands from stdin; EOF triggers clean shutdown.
	go func() {
		defer cancel()
		sc := bufio.NewScanner(os.Stdin)
		sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" {
				continue
			}
			var cmd Command
			if err := json.Unmarshal([]byte(line), &cmd); err != nil {
				em.send(ErrorEvent{Event: "error", Message: fmt.Sprintf("invalid command: %v", err)})
				continue
			}
			switch cmd.Cmd {
			case "login":
				go func() {
					lctx, lcancel := context.WithTimeout(ctx, 10*time.Second)
					defer lcancel()
					if err := lc.StartLoginInteractive(lctx); err != nil {
						em.send(ErrorEvent{Event: "error", Message: fmt.Sprintf("login failed: %v", err)})
					}
				}()
			case "logout":
				serve.stopAll()
				fwd.closeAll()
				go func() {
					lctx, lcancel := context.WithTimeout(ctx, 10*time.Second)
					defer lcancel()
					if err := lc.Logout(lctx); err != nil {
						em.send(LogoutEvent{Event: "logout", OK: false, Error: err.Error()})
					} else {
						em.send(LogoutEvent{Event: "logout", OK: true})
					}
				}()
			case "serve":
				peers := make(map[string]bool, len(cmd.AllowedPeers))
				for _, p := range cmd.AllowedPeers {
					if p != "" {
						peers[p] = true
					}
				}
				serve.set(serveSpec{
					active:       true,
					page:         cmd.Page,
					gate:         cmd.Gate,
					agent:        cmd.Agent,
					https:        cmd.HTTPS,
					allowedPeers: peers,
				})
			case "unserve":
				serve.stopAll()
				em.send(ServeEvent{Event: "serve", Ports: []int{}})
			case "forward":
				fwd.open(cmd.ID, cmd.Target, cmd.Ports)
			case "unforward":
				fwd.close(cmd.ID)
				em.send(ForwardEvent{Event: "forward", ID: cmd.ID, OK: true})
			case "shutdown":
				return
			default:
				em.send(ErrorEvent{Event: "error", Message: fmt.Sprintf("unknown command: %s", cmd.Cmd)})
			}
		}
	}()

	<-ctx.Done()
	fwd.closeAll()
	serve.stopAll()
	_ = srv.Close()
}
