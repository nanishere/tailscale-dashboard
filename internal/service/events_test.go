package service

import "testing"

func TestEventLogRingBufferAndFilter(t *testing.T) {
	log := NewEventLog(3)
	log.Add("info", "system", "first")
	log.Add("warn", "health", "second warning")
	log.Add("info", "network", "macbook-pro online")
	log.Add("error", "file", "upload failed")

	all := log.List("", "")
	if len(all) != 3 {
		t.Fatalf("expected ring buffer cap 3, got %d", len(all))
	}
	if all[0].Message != "upload failed" || all[2].Message != "second warning" {
		t.Fatalf("unexpected order: %+v", all)
	}

	netOnly := log.List("network", "")
	if len(netOnly) != 1 || netOnly[0].Message != "macbook-pro online" {
		t.Fatalf("category filter failed: %+v", netOnly)
	}

	searched := log.List("all", "WARNING")
	if len(searched) != 1 || searched[0].Level != "warn" {
		t.Fatalf("query filter failed: %+v", searched)
	}
}
