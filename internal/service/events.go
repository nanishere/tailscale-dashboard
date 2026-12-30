package service

import (
	"strings"
	"sync"
	"time"
)

const defaultEventCapacity = 200

// EventEntry represents a single read-only runtime event stored in memory.
type EventEntry struct {
	ID       int64     `json:"id"`
	Time     time.Time `json:"time"`
	Level    string    `json:"level"`    // "info" | "warn" | "error"
	Category string    `json:"category"` // "system" | "health" | "network" | "ping" | "stun" | "file"
	Message  string    `json:"message"`
}

// EventLog is a bounded, thread-safe in-memory ring buffer for dashboard events.
// It never writes to disk or stores secrets.
type EventLog struct {
	mu       sync.RWMutex
	capacity int
	entries  []EventEntry
	nextID   int64
}

// NewEventLog creates an EventLog holding at most capacity entries.
func NewEventLog(capacity int) *EventLog {
	if capacity <= 0 {
		capacity = defaultEventCapacity
	}
	return &EventLog{
		capacity: capacity,
		entries:  make([]EventEntry, 0, capacity),
		nextID:   1,
	}
}

// Add appends a new event entry, evicting the oldest when full.
func (l *EventLog) Add(level, category, message string) {
	if l == nil {
		return
	}
	msg := strings.TrimSpace(message)
	if msg == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()

	entry := EventEntry{
		ID:       l.nextID,
		Time:     time.Now().UTC(),
		Level:    normalizeLevel(level),
		Category: strings.ToLower(strings.TrimSpace(category)),
		Message:  msg,
	}
	l.nextID++

	if len(l.entries) >= l.capacity {
		copy(l.entries, l.entries[1:])
		l.entries[len(l.entries)-1] = entry
	} else {
		l.entries = append(l.entries, entry)
	}
}

// List returns matching events in reverse chronological order (newest first).
func (l *EventLog) List(category, query string) []EventEntry {
	if l == nil {
		return []EventEntry{}
	}
	cat := strings.ToLower(strings.TrimSpace(category))
	q := strings.ToLower(strings.TrimSpace(query))

	l.mu.RLock()
	defer l.mu.RUnlock()

	out := make([]EventEntry, 0, len(l.entries))
	for i := len(l.entries) - 1; i >= 0; i-- {
		e := l.entries[i]
		if cat != "" && cat != "all" && e.Category != cat {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(e.Message), q) && !strings.Contains(e.Category, q) && !strings.Contains(e.Level, q) {
			continue
		}
		out = append(out, e)
	}
	return out
}

func normalizeLevel(level string) string {
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "warn", "warning":
		return "warn"
	case "error", "err":
		return "error"
	default:
		return "info"
	}
}
