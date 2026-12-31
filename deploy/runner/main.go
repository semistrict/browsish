// Loopback origin for an authenticated HTTPS tunnel from the Browsish Worker.
package main

import (
	"context"
	"crypto/subtle"
	"errors"
	"flag"
	"log"
	"net/http"
	"net/http/httputil"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	disk "github.com/semistrict/cladefs/go/cladefsd/v1"
	vm "github.com/semistrict/cladefs/go/machined/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
)

const lease = 15 * time.Minute

var validID = regexp.MustCompile("^[0-9a-f]{32}$")

type runner struct {
	machines
	token   string
	limit   int
	mu      sync.Mutex
	expires map[string]time.Time
}

func main() {
	limit := flag.Int("limit", 1, "maximum concurrent guests")
	flag.Parse()
	b, err := os.ReadFile("/etc/browsish-runner/token")
	if err != nil {
		log.Fatal(err)
	}
	token := strings.TrimSpace(string(b))
	if len(token) < 32 || *limit < 1 {
		log.Fatal("invalid token or limit")
	}
	conn, err := grpc.NewClient("unix:///run/browsish-vm/m.sock", grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		log.Fatal(err)
	}
	defer conn.Close()
	s := &runner{machines: machines{vm.NewMachinedClient(conn), disk.NewCladefsdClient(conn)}, token: token, limit: *limit, expires: map[string]time.Time{}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	list, err := s.ListMachines(ctx, &vm.ListMachinesRequest{}, grpc.WaitForReady(true))
	cancel()
	if err != nil {
		log.Fatal(err)
	}
	for _, m := range list.Machines {
		if strings.HasPrefix(m.Name, "br-") {
			s.expires[m.Name] = time.Now().Add(lease)
		}
	}
	go func() {
		for range time.Tick(30 * time.Second) {
			s.reap()
		}
	}()
	server := &http.Server{Addr: "127.0.0.1:4751", Handler: s, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: time.Minute}
	log.Fatal(server.ListenAndServe())
}

func (s *runner) lookup(ctx context.Context, name string) (*vm.Machine, error) {
	found, err := s.GetMachine(ctx, &vm.GetMachineRequest{Name: name})
	if status.Code(err) == codes.NotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return found.Machine, nil
}

func running(m *vm.Machine) bool {
	return m.GetStatus().GetState() == vm.MachineState_MACHINE_STATE_RUNNING
}

// Lock only lifecycle transitions. Proxying, including long-lived WebSockets,
// never holds this lock. A boot ID is never reused, even on the same profile.
func (s *runner) start(name string, r *http.Request) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.expires[name]; exists || len(s.expires) >= s.limit {
		return errors.New("runner at capacity or duplicate boot")
	}
	ctx, cancel := context.WithTimeout(r.Context(), 40*time.Second)
	defer cancel()
	if _, err := s.boot(ctx, name, r.Body); err != nil {
		return err
	}
	s.expires[name] = time.Now().Add(lease)
	return nil
}

func (s *runner) stop(name string, m *vm.Machine) error {
	if running(m) {
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		// Normally the Worker has already quiesced and detached. On lease
		// expiry let the entrypoint's SIGTERM trap flush pending commits.
		if err := guest(ctx, m.VsockSocket, "POST", "stop", nil); err != nil {
			log.Printf("guest shutdown: %v", err)
		}
	}
	if m != nil {
		if err := s.remove(name, m.Spec.Root); err != nil {
			return err
		}
	}
	delete(s.expires, name)
	return nil
}

func (s *runner) reap() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for name, deadline := range s.expires {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		m, err := s.lookup(ctx, name)
		cancel()
		if err != nil {
			log.Print(err)
			continue
		}
		if !running(m) || time.Now().After(deadline) {
			if err := s.stop(name, m); err != nil {
				log.Print(err)
			}
		}
	}
}

func (s *runner) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Runner-Key")), []byte(s.token)) != 1 {
		http.Error(w, "unauthorized", 401)
		return
	}
	id, op := r.Header.Get("X-Runner-Id"), r.Header.Get("X-Runner-Op")
	r.Header.Del("X-Runner-Key")
	r.Header.Del("X-Runner-Id")
	r.Header.Del("X-Runner-Op")
	if !validID.MatchString(id) {
		http.Error(w, "invalid boot ID", 400)
		return
	}
	name := "br-" + id
	switch op {
	case "4747", "4748", "4749":
	case "start", "stop", "renew", "exec":
		if r.Method != "POST" || r.URL.Path != "/" {
			http.Error(w, "invalid control request", 400)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	default:
		http.Error(w, "invalid operation", 400)
		return
	}
	if op == "start" {
		if err := s.start(name, r); err != nil {
			log.Printf("start: %v", err)
			http.Error(w, "runner unavailable or full", 503)
			return
		}
		w.WriteHeader(204)
		return
	}
	if op == "renew" || op == "stop" {
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	m, err := s.lookup(r.Context(), name)
	if err != nil {
		http.Error(w, "VM service unavailable", 503)
		return
	}
	if op == "stop" || !running(m) && op == "renew" {
		if err := s.stop(name, m); err != nil {
			http.Error(w, "cleanup failed", 503)
			return
		}
		if op == "stop" {
			w.WriteHeader(204)
			return
		}
	}
	if !running(m) {
		w.Header().Set("X-Runner-State", "gone")
		w.WriteHeader(410)
		return
	}
	if op == "renew" {
		s.expires[name] = time.Now().Add(lease)
		w.WriteHeader(204)
		return
	}
	proxy(w, r, m.VsockSocket, op)
}

func proxy(w http.ResponseWriter, r *http.Request, socket, op string) {
	port := op
	if op == "exec" {
		port = "80"
	}
	p := httputil.ReverseProxy{
		Transport: transport(socket, port),
		Rewrite: func(p *httputil.ProxyRequest) {
			p.Out.URL.Scheme = "http"
			p.Out.URL.Host = "container"
			p.Out.Host = "container"
			if op == "exec" {
				p.Out.URL.Path = "/exec"
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			resp.Header.Del("X-Runner-State")
			resp.Header.Set("Cache-Control", "private, no-store")
			return nil
		},
	}
	p.ServeHTTP(w, r)
}
