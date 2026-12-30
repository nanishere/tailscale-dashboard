package service

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"unicode"

	"tailscale-dashboard/internal/tailscale"
)

// DefaultMaxUploadBytes is the default 2 GiB single-file limit for Taildrop uploads.
const DefaultMaxUploadBytes int64 = 2 << 30

var (
	ErrInvalidFilename = errors.New("invalid filename")
	ErrInvalidTarget   = errors.New("target device is offline or not in tailnet")
	ErrFileTooLarge    = errors.New("file exceeds configured upload limit")
	ErrFileNotFound    = errors.New("waiting file not found")
	ErrSaveDisabled    = errors.New("saving to NAS directory is disabled")
)

// InboxView is the sanitized payload returned for the Taildrop inbox.
// It intentionally never exposes the host saveDir path.
type InboxView struct {
	Files          []tailscale.WaitingFile `json:"files"`
	SaveEnabled    bool                    `json:"saveEnabled"`
	MaxUploadBytes int64                   `json:"maxUploadBytes"`
}

// FileService coordinates Taildrop send/receive transfers with strict safety boundaries.
type FileService struct {
	client         tailscale.Client
	maxUploadBytes int64
	saveDir        string
	events         *EventLog
}

// NewFileService creates a Taildrop FileService.
func NewFileService(client tailscale.Client, maxUploadBytes int64, saveDir string, events *EventLog) *FileService {
	if maxUploadBytes <= 0 {
		maxUploadBytes = DefaultMaxUploadBytes
	}
	return &FileService{
		client:         client,
		maxUploadBytes: maxUploadBytes,
		saveDir:        strings.TrimSpace(saveDir),
		events:         events,
	}
}

// MaxUploadBytes returns the configured single-file upload limit in bytes.
func (s *FileService) MaxUploadBytes() int64 {
	return s.maxUploadBytes
}

// SanitizeFilename validates and strips any directory traversal components.
func SanitizeFilename(name string) (string, error) {
	if strings.ContainsRune(name, '\x00') {
		return "", ErrInvalidFilename
	}
	if strings.ContainsAny(name, `/\`) {
		return "", ErrInvalidFilename
	}
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return "", ErrInvalidFilename
	}
	base := filepath.Base(trimmed)
	if base != trimmed || base == "." || base == ".." || len(base) > 255 {
		return "", ErrInvalidFilename
	}
	for _, r := range base {
		if unicode.IsControl(r) {
			return "", ErrInvalidFilename
		}
	}
	return base, nil
}

// Targets lists online peers in the current tailnet eligible for Taildrop.
func (s *FileService) Targets(ctx context.Context) ([]tailscale.FileTarget, error) {
	return s.client.FileTargets(ctx)
}

// Inbox returns the current waiting Taildrop files and capability flags.
func (s *FileService) Inbox(ctx context.Context) (*InboxView, error) {
	files, err := s.client.WaitingFiles(ctx)
	if err != nil {
		return nil, err
	}
	if files == nil {
		files = []tailscale.WaitingFile{}
	}
	return &InboxView{
		Files:          files,
		SaveEnabled:    s.saveDir != "",
		MaxUploadBytes: s.maxUploadBytes,
	}, nil
}

// SendFile validates the target and filename, stages the upload in a temporary file,
// pushes it to the peer via Taildrop, and unconditionally deletes the temp file.
func (s *FileService) SendFile(ctx context.Context, targetID, rawFilename string, r io.Reader) (string, int64, error) {
	cleanName, err := SanitizeFilename(rawFilename)
	if err != nil {
		return "", 0, err
	}

	targetID = strings.TrimSpace(targetID)
	if targetID == "" {
		return "", 0, ErrInvalidTarget
	}

	targets, err := s.client.FileTargets(ctx)
	if err != nil {
		return "", 0, err
	}
	found := false
	for _, t := range targets {
		if t.ID == targetID && t.Online {
			found = true
			break
		}
	}
	if !found {
		return "", 0, ErrInvalidTarget
	}

	tmp, err := os.CreateTemp("", "taildrop-send-*")
	if err != nil {
		return "", 0, errors.New("failed to create temporary staging file")
	}
	tmpPath := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}()

	written, err := io.Copy(tmp, io.LimitReader(r, s.maxUploadBytes+1))
	if err != nil {
		return "", 0, errors.New("failed to buffer upload")
	}
	if written > s.maxUploadBytes {
		return "", 0, ErrFileTooLarge
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		return "", 0, errors.New("failed to rewind temporary file")
	}

	if err := s.client.PutFile(ctx, targetID, cleanName, tmp, written); err != nil {
		s.events.Add("error", "file", fmt.Sprintf("发送失败：%s", cleanName))
		return "", 0, err
	}
	s.events.Add("info", "file", fmt.Sprintf("已发送 %s（%d B）", cleanName, written))
	return cleanName, written, nil
}

// DownloadWaitingFile streams a waiting file to w and deletes it from Taildrop on success.
func (s *FileService) DownloadWaitingFile(ctx context.Context, rawName string, w http.ResponseWriter) error {
	cleanName, err := SanitizeFilename(rawName)
	if err != nil {
		return err
	}

	if err := s.ensureWaitingFileExists(ctx, cleanName); err != nil {
		return err
	}

	rc, size, err := s.client.GetWaitingFile(ctx, cleanName)
	if err != nil {
		return err
	}
	defer rc.Close()

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", formatAttachmentHeader(cleanName))
	w.Header().Set("Cache-Control", "no-store")
	if size >= 0 {
		w.Header().Set("Content-Length", fmt.Sprintf("%d", size))
	}

	if _, err := io.Copy(w, rc); err != nil {
		return err
	}
	_ = s.client.DeleteWaitingFile(ctx, cleanName)
	s.events.Add("info", "file", fmt.Sprintf("已下载并清理收件箱文件：%s", cleanName))
	return nil
}

// SaveWaitingFile saves a waiting file into the preconfigured TAILDROP_SAVE_DIR
// without allowing arbitrary directory browsing or traversal, then deletes it from Taildrop.
func (s *FileService) SaveWaitingFile(ctx context.Context, rawName string) (string, error) {
	if s.saveDir == "" {
		return "", ErrSaveDisabled
	}

	cleanName, err := SanitizeFilename(rawName)
	if err != nil {
		return "", err
	}

	if err := s.ensureWaitingFileExists(ctx, cleanName); err != nil {
		return "", err
	}

	absDir, err := filepath.Abs(s.saveDir)
	if err != nil {
		return "", errors.New("invalid save directory configuration")
	}
	if err := os.MkdirAll(absDir, 0o755); err != nil {
		return "", errors.New("save directory is not writable")
	}

	destName, destPath, err := resolveUniqueDest(absDir, cleanName)
	if err != nil {
		return "", err
	}

	rc, _, err := s.client.GetWaitingFile(ctx, cleanName)
	if err != nil {
		return "", err
	}
	defer rc.Close()

	tmp, err := os.CreateTemp(absDir, ".taildrop-save-*")
	if err != nil {
		return "", errors.New("failed to create staging file in save directory")
	}
	tmpPath := tmp.Name()
	cleanupTmp := true
	defer func() {
		_ = tmp.Close()
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := io.Copy(tmp, rc); err != nil {
		return "", errors.New("failed to write file to save directory")
	}
	if err := tmp.Close(); err != nil {
		return "", errors.New("failed to flush saved file")
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		return "", errors.New("failed to finalize saved file")
	}
	cleanupTmp = false

	_ = s.client.DeleteWaitingFile(ctx, cleanName)
	s.events.Add("info", "file", fmt.Sprintf("已保存到 NAS 目录：%s", destName))
	return destName, nil
}

func (s *FileService) ensureWaitingFileExists(ctx context.Context, cleanName string) error {
	files, err := s.client.WaitingFiles(ctx)
	if err != nil {
		return err
	}
	for _, f := range files {
		if f.Name == cleanName {
			return nil
		}
	}
	return ErrFileNotFound
}

func resolveUniqueDest(absDir, cleanName string) (string, string, error) {
	ext := filepath.Ext(cleanName)
	stem := strings.TrimSuffix(cleanName, ext)

	for i := 0; i < 1000; i++ {
		candidate := cleanName
		if i > 0 {
			candidate = fmt.Sprintf("%s (%d)%s", stem, i, ext)
		}
		full := filepath.Join(absDir, candidate)
		rel, err := filepath.Rel(absDir, full)
		if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
			return "", "", ErrInvalidFilename
		}
		if _, err := os.Stat(full); errors.Is(err, os.ErrNotExist) {
			return candidate, full, nil
		}
	}
	return "", "", errors.New("too many duplicate filenames in save directory")
}

func formatAttachmentHeader(filename string) string {
	ascii := strings.Map(func(r rune) rune {
		if r == '"' || r == '\\' || r < 0x20 || r > 0x7e {
			return '_'
		}
		return r
	}, filename)
	return fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, ascii, url.PathEscape(filename))
}
