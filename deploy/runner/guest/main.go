// PID 1 and the host-only management endpoint inside a Browsish microVM.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/mdlayher/vsock"
	"golang.org/x/sys/unix"
)

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func main() {
	if os.Getpid() == 1 {
		// Keep an init separate from the agent so reaping orphaned Chrome helpers
		// never races Go's Wait on commands we started.
		for _, m := range [][2]string{{"devtmpfs", "/dev"}, {"proc", "/proc"}, {"sysfs", "/sys"}, {"devpts", "/dev/pts"}, {"tmpfs", "/dev/shm"}} {
			must(os.MkdirAll(m[1], 0755))
			if err := unix.Mount(m[0], m[1], m[0], 0, ""); err != unix.EBUSY {
				must(err)
			}
		}
		for name, target := range map[string]string{
			"fd": "/proc/self/fd", "stdin": "/proc/self/fd/0", "stdout": "/proc/self/fd/1", "stderr": "/proc/self/fd/2",
		} {
			if err := os.Symlink(target, "/dev/"+name); !os.IsExist(err) {
				must(err)
			}
		}
		child := exec.Command("/init", "agent")
		child.Stdout, child.Stderr = os.Stdout, os.Stderr
		must(child.Start())
		for {
			pid, err := unix.Wait4(-1, nil, 0, nil)
			if err == unix.EINTR {
				continue
			}
			must(err)
			if pid == child.Process.Pid {
				must(unix.Reboot(unix.LINUX_REBOOT_CMD_POWER_OFF))
			}
		}
	}
	if len(os.Args) != 2 || os.Args[1] != "agent" || os.Getppid() != 1 {
		log.Fatal("guest only")
	}
	must(os.Setenv("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"))
	must(exec.Command("ip", "link", "set", "lo", "up").Run())
	must(os.WriteFile("/etc/resolv.conf", []byte("nameserver 10.0.2.1\n"), 0644))
	must(os.WriteFile("/etc/hosts", []byte("127.0.0.1 localhost browsish\n::1 localhost\n"), 0644))
	must(os.WriteFile("/etc/hostname", []byte("browsish\n"), 0644))
	must(unix.Sethostname([]byte("browsish")))
	for _, p := range []uint32{4747, 4748, 4749} {
		l, err := vsock.Listen(p, nil)
		must(err)
		go forward(hostOnly{l}, p)
	}
	l, err := vsock.Listen(80, nil)
	must(err)
	var a agent
	mux := http.NewServeMux()
	mux.HandleFunc("POST /start", a.start)
	mux.HandleFunc("POST /exec", run)
	mux.HandleFunc("POST /stop", a.stop)
	mux.HandleFunc("GET /ready", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })
	must(http.Serve(hostOnly{l}, mux))
}

// Refuse the guest's own AF_VSOCK loopback, including connections from Chrome.
type hostOnly struct{ net.Listener }

func (l hostOnly) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if c.RemoteAddr().(*vsock.Addr).ContextID == vsock.Host {
			return c, nil
		}
		c.Close()
	}
}

func forward(l net.Listener, port uint32) {
	for {
		c, err := l.Accept()
		must(err)
		go func() {
			defer c.Close()
			tcp, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), time.Second)
			if err != nil {
				return
			}
			defer tcp.Close()
			go func() { io.Copy(tcp, c); tcp.(*net.TCPConn).CloseWrite() }()
			io.Copy(c, tcp)
		}()
	}
}

type agent struct {
	mu      sync.Mutex
	process *os.Process
	done    chan struct{}
}

func command(args []string, env map[string]string) *exec.Cmd {
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Env = []string{"HOME=/root", "PATH=" + os.Getenv("PATH"), "LANG=C.UTF-8"}
	for k, v := range env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	return cmd
}

func (a *agent) start(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Env         map[string]string
		Maintenance bool
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil {
		http.Error(w, "invalid start", 400)
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.process != nil {
		http.Error(w, "already started", 409)
		return
	}
	args := []string{"/usr/local/bin/browsish-runtime", "boot"}
	if req.Maintenance {
		args = []string{"sleep", "infinity"}
	}
	cmd := command(args, req.Env)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		http.Error(w, "entrypoint failed", 500)
		return
	}
	a.process = cmd.Process
	a.done = make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(a.done)
		time.Sleep(time.Second)
		os.Exit(0)
	}()
	w.WriteHeader(204)
}

func (a *agent) stop(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.process != nil {
		a.process.Signal(unix.SIGTERM)
		select {
		case <-a.done:
		case <-r.Context().Done():
			return
		}
	}
	w.WriteHeader(204)
}

func run(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Args  []string
		Env   map[string]string
		Stdin string
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Args) == 0 {
		http.Error(w, "invalid exec", 400)
		return
	}
	cmd := command(req.Args, req.Env)
	var out, stderr bytes.Buffer
	cmd.Stdin, cmd.Stdout, cmd.Stderr = strings.NewReader(req.Stdin), &out, &stderr
	// Some commands launch daemons. Never wait forever on inherited pipe FDs.
	cmd.WaitDelay = 2 * time.Second
	code := 0
	if err := cmd.Run(); err != nil {
		if cmd.ProcessState == nil {
			code = 127
		} else {
			code = cmd.ProcessState.ExitCode()
		}
	}
	json.NewEncoder(w).Encode(map[string]any{"exitCode": code, "stdout": out.String(), "stderr": stderr.String()})
}
