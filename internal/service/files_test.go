package service

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"tailscale-dashboard/internal/tailscale"
)

type fakeFileClient struct {
	targets []tailscale.FileTarget
	waiting map[string][]byte
	sent    map[string][]byte
	deleted []string
}

func (f *fakeFileClient) Status(_ context.Context) (*tailscale.StatusResponse, error) {
	return &tailscale.StatusResponse{}, nil
}
func (f *fakeFileClient) Ping(_ context.Context, _ string) (*tailscale.PingResult, error) {
	return nil, nil
}
func (f *fakeFileClient) FileTargets(_ context.Context) ([]tailscale.FileTarget, error) {
	return f.targets, nil
}
func (f *fakeFileClient) PutFile(_ context.Context, targetID, filename string, body io.Reader, _ int64) error {
	b, err := io.ReadAll(body)
	if err != nil {
		return err
	}
	if f.sent == nil {
		f.sent = make(map[string][]byte)
	}
	f.sent[targetID+"/"+filename] = b
	return nil
}
func (f *fakeFileClient) WaitingFiles(_ context.Context) ([]tailscale.WaitingFile, error) {
	out := make([]tailscale.WaitingFile, 0, len(f.waiting))
	for name, b := range f.waiting {
		out = append(out, tailscale.WaitingFile{Name: name, Size: int64(len(b))})
	}
	return out, nil
}
func (f *fakeFileClient) GetWaitingFile(_ context.Context, name string) (io.ReadCloser, int64, error) {
	b, ok := f.waiting[name]
	if !ok {
		return nil, 0, errors.New("not found")
	}
	return io.NopCloser(bytes.NewReader(b)), int64(len(b)), nil
}
func (f *fakeFileClient) DeleteWaitingFile(_ context.Context, name string) error {
	f.deleted = append(f.deleted, name)
	delete(f.waiting, name)
	return nil
}
func (f *fakeFileClient) DERPMap(_ context.Context) (*tailscale.DERPMapResponse, error) {
	return &tailscale.DERPMapResponse{}, nil
}

func TestSanitizeFilename(t *testing.T) {
	valid := []string{"report.pdf", "photo 2026.png", "中文文件.txt"}
	for _, v := range valid {
		if got, err := SanitizeFilename(v); err != nil || got != v {
			t.Fatalf("expected valid %q, got %q err=%v", v, got, err)
		}
	}

	invalid := []string{"", ".", "..", "../etc/passwd", "a/b.txt", `a\b.txt`, "bad\x00name", "line\nbreak"}
	for _, v := range invalid {
		if _, err := SanitizeFilename(v); !errors.Is(err, ErrInvalidFilename) {
			t.Fatalf("expected ErrInvalidFilename for %q, got %v", v, err)
		}
	}
}

func TestSendFileBoundsAndCleanup(t *testing.T) {
	fc := &fakeFileClient{
		targets: []tailscale.FileTarget{
			{ID: "peer-1", HostName: "macbook", Online: true},
			{ID: "peer-off", HostName: "old-phone", Online: false},
		},
	}
	svc := NewFileService(fc, 16, "", nil)

	// Reject unknown or offline peer
	if _, _, err := svc.SendFile(context.Background(), "peer-off", "a.txt", strings.NewReader("hi")); !errors.Is(err, ErrInvalidTarget) {
		t.Fatalf("expected ErrInvalidTarget for offline peer, got %v", err)
	}
	if _, _, err := svc.SendFile(context.Background(), "stranger", "a.txt", strings.NewReader("hi")); !errors.Is(err, ErrInvalidTarget) {
		t.Fatalf("expected ErrInvalidTarget for stranger peer, got %v", err)
	}

	// Enforce size limit
	if _, _, err := svc.SendFile(context.Background(), "peer-1", "big.bin", strings.NewReader(strings.Repeat("x", 32))); !errors.Is(err, ErrFileTooLarge) {
		t.Fatalf("expected ErrFileTooLarge, got %v", err)
	}

	// Valid send succeeds
	name, n, err := svc.SendFile(context.Background(), "peer-1", "hello.txt", strings.NewReader("hello"))
	if err != nil || name != "hello.txt" || n != 5 {
		t.Fatalf("unexpected send result: name=%q n=%d err=%v", name, n, err)
	}
	if string(fc.sent["peer-1/hello.txt"]) != "hello" {
		t.Fatalf("unexpected sent payload: %q", string(fc.sent["peer-1/hello.txt"]))
	}
}

func TestDownloadAndOptionalSaveDir(t *testing.T) {
	fc := &fakeFileClient{
		waiting: map[string][]byte{
			"note.txt": []byte("taildrop-content"),
			"dup.txt":  []byte("new-version"),
		},
	}

	// Default disabled saveDir
	disabledSvc := NewFileService(fc, 1024, "", nil)
	inbox, err := disabledSvc.Inbox(context.Background())
	if err != nil || inbox.SaveEnabled {
		t.Fatalf("expected SaveEnabled=false, got %+v err=%v", inbox, err)
	}
	if _, err := disabledSvc.SaveWaitingFile(context.Background(), "note.txt"); !errors.Is(err, ErrSaveDisabled) {
		t.Fatalf("expected ErrSaveDisabled, got %v", err)
	}

	// Download deletes waiting file after streaming
	rec := httptest.NewRecorder()
	if err := disabledSvc.DownloadWaitingFile(context.Background(), "note.txt", rec); err != nil {
		t.Fatalf("download failed: %v", err)
	}
	if rec.Body.String() != "taildrop-content" {
		t.Fatalf("unexpected body: %q", rec.Body.String())
	}
	if len(fc.deleted) != 1 || fc.deleted[0] != "note.txt" {
		t.Fatalf("expected note.txt deleted, got %v", fc.deleted)
	}

	// Enabled saveDir prevents overwrite by appending suffix
	tmpDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(tmpDir, "dup.txt"), []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	saveSvc := NewFileService(fc, 1024, tmpDir, nil)
	savedAs, err := saveSvc.SaveWaitingFile(context.Background(), "dup.txt")
	if err != nil {
		t.Fatalf("save failed: %v", err)
	}
	if savedAs != "dup (1).txt" {
		t.Fatalf("expected collision rename dup (1).txt, got %q", savedAs)
	}
	gotBytes, err := os.ReadFile(filepath.Join(tmpDir, savedAs))
	if err != nil || string(gotBytes) != "new-version" {
		t.Fatalf("saved file mismatch: %q err=%v", string(gotBytes), err)
	}
}
