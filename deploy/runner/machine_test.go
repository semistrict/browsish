package main

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	vm "github.com/semistrict/cladefs/go/machined/v1"
	"google.golang.org/grpc"
)

type guestStub struct {
	vm.MachinedClient
	socket string
}

func (g guestStub) GetMachine(_ context.Context, req *vm.GetMachineRequest, _ ...grpc.CallOption) (*vm.GetMachineResponse, error) {
	return &vm.GetMachineResponse{Machine: &vm.Machine{
		Name: req.Name, VsockSocket: g.socket, Status: &vm.MachineStatus{State: vm.MachineState_MACHINE_STATE_RUNNING},
	}}, nil
}

func TestRequestBoundary(t *testing.T) {
	s := &runner{token: "private"}
	for _, test := range []struct {
		token, id, op string
		want          int
	}{
		{"", "x", "exec", 401}, {"bad", "x", "stop", 401}, {"private", "other-vm", "renew", 400},
		{"private", strings.Repeat("1", 32), "80", 400}, {"private", strings.Repeat("1", 32), "exec", 400},
	} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest("GET", "/ws", nil)
		req.Header.Set("X-Runner-Key", test.token)
		req.Header.Set("X-Runner-Id", test.id)
		req.Header.Set("X-Runner-Op", test.op)
		s.ServeHTTP(w, req)
		if w.Code != test.want {
			t.Errorf("got %d for %+v", w.Code, test)
		}
	}
}

func TestWebSocket(t *testing.T) {
	// Speak the Firecracker host handshake, then a browser socket upgrade.
	socket := filepath.Join(t.TempDir(), "vm")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	server := httptest.NewServer(&runner{token: "private", machines: machines{MachinedClient: guestStub{socket: socket}}})
	defer server.Close()
	client, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	client.SetDeadline(time.Now().Add(10 * time.Second))
	io.WriteString(client, "GET /ws?q=1 HTTP/1.1\r\nHost: example.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Runner-Id: "+strings.Repeat("1", 32)+"\r\nX-Runner-Key: private\r\nX-Runner-Op: 4747\r\nX-Browsish-Readonly: 1\r\n\r\n")
	listener.(*net.UnixListener).SetDeadline(time.Now().Add(10 * time.Second))
	guest, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer guest.Close()
	guest.SetDeadline(time.Now().Add(10 * time.Second))
	in := bufio.NewReader(guest)
	if line, _ := in.ReadString('\n'); line != "CONNECT 4747\n" {
		t.Fatal(line)
	}
	io.WriteString(guest, "OK 4747\n")
	req, err := http.ReadRequest(in)
	if err != nil {
		t.Fatal(err)
	}
	if req.RequestURI != "/ws?q=1" || req.Header.Get("Upgrade") != "websocket" || req.Header.Get("X-Browsish-Readonly") != "1" {
		t.Fatal(req)
	}
	for _, key := range []string{"X-Runner-Key", "X-Runner-Id", "X-Runner-Op"} {
		if req.Header.Get(key) != "" {
			t.Fatal(key)
		}
	}
	io.WriteString(guest, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	out := bufio.NewReader(client)
	res, err := http.ReadResponse(out, req)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != 101 {
		t.Fatal(res.Status)
	}
	io.WriteString(client, "ping\n")
	if line, _ := in.ReadString('\n'); line != "ping\n" {
		t.Fatal(line)
	}
	io.WriteString(guest, "pong\n")
	if line, _ := out.ReadString('\n'); line != "pong\n" {
		t.Fatal(line)
	}
}
