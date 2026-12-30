package web

import (
	"embed"
	"io/fs"
)

//go:embed index.html assets/*
var rawFS embed.FS

// FS returns the embedded frontend filesystem rooted at index.html.
func FS() fs.FS {
	return rawFS
}
