package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"time"

	disk "github.com/semistrict/cladefs/go/cladefsd/v1"
	vm "github.com/semistrict/cladefs/go/machined/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type machines struct {
	vm.MachinedClient
	disk.CladefsdClient
}

// The guest only accepts host vsock connections. No host port, tap, LAN
// routing, Docker socket or host filesystem is shared with a browser.
func transport(socket, port string) *http.Transport {
	return &http.Transport{DisableCompression: true, DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			c, err := (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, "unix", socket)
			if err != nil {
				return nil, err
			}
			c.SetDeadline(time.Now().Add(3 * time.Second))
			if _, err = fmt.Fprintf(c, "CONNECT %s\n", port); err == nil {
				var line string
				line, err = bufio.NewReader(c).ReadString('\n')
				if err == nil && !strings.HasPrefix(line, "OK ") {
					err = fmt.Errorf("vsock refused connection")
				}
			}
			if err != nil {
				c.Close()
				return nil, err
			}
			c.SetDeadline(time.Time{})
			return c, nil
		}}
}

func guest(ctx context.Context, socket, method, path string, body io.Reader) error {
	req, err := http.NewRequestWithContext(ctx, method, "http://guest/"+path, body)
	if err != nil {
		return err
	}
	res, err := transport(socket, "80").RoundTrip(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 204 {
		return fmt.Errorf("guest %s returned %d", path, res.StatusCode)
	}
	return nil
}

func (m machines) boot(ctx context.Context, name string, body io.Reader) (socket string, err error) {
	root, err := m.ImportImage(ctx, &disk.ImportImageRequest{
		Image: "/var/lib/browsish-runner/boot.tar", Capacity: 20 << 30, Ephemeral: true,
		Filesystem: disk.ImportFilesystem_IMPORT_FILESYSTEM_EXT4,
	})
	if err != nil {
		return "", err
	}
	cell := &vm.Cell{Tenant: root.Tenant, Cell: root.Cell}
	defer func() {
		if err != nil {
			if e := m.remove(name, cell); e != nil {
				log.Print(e)
			}
		}
	}()
	_, err = m.CreateMachine(ctx, &vm.CreateMachineRequest{Name: name, Spec: &vm.MachineSpec{
		Root: cell, Vcpus: 2, MemoryBytes: 4 << 30, Balloon: true,
		Boot:    &vm.Boot{Kernel: "kernel", CommandLine: "init=/init quiet"},
		Network: &vm.Network{Egress: []*vm.EgressRule{{Action: vm.EgressAction_EGRESS_ACTION_ALLOW, Host: "*"}}},
	}})
	if err != nil {
		return "", err
	}
	started, err := m.StartMachine(ctx, &vm.StartMachineRequest{Name: name})
	if err != nil {
		return "", err
	}
	socket = started.Machine.VsockSocket
	// Only retry the readiness check. The entrypoint takes a fenced profile
	// placement and must run at most once for this boot.
	for {
		if e := guest(ctx, socket, "GET", "ready", nil); e == nil {
			break
		}
		select {
		case <-ctx.Done():
			return "", fmt.Errorf("guest readiness: %w", ctx.Err())
		case <-time.After(100 * time.Millisecond):
		}
	}
	return socket, guest(ctx, socket, "POST", "start", body)
}

func (m machines) remove(name string, cell *vm.Cell) error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, err := m.DeleteMachine(ctx, &vm.DeleteMachineRequest{Name: name, Force: true})
	if err != nil && status.Code(err) != codes.NotFound {
		return err
	}
	_, err = m.DeleteCell(ctx, &disk.DeleteCellRequest{Tenant: cell.Tenant, Cell: cell.Cell})
	if status.Code(err) == codes.NotFound {
		return nil
	}
	return err
}
