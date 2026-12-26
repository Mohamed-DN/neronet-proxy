// Package localpage is what the pages have in common that a program shows in the browser of the computer it runs on: the
// guide of neronet-server and the signing page of neronet-sign.
package localpage

import (
	"bytes"
	_ "embed"
	"net/http"
)

var (
	//go:embed shared.css
	css []byte
	//go:embed shared.js
	js []byte
)

// Build puts the shared style and script into a page, where it names them.
func Build(page []byte) []byte {
	page = bytes.Replace(page, []byte("/*shared.css*/\n"), css, 1)
	return bytes.Replace(page, []byte("/*shared.js*/\n"), js, 1)
}

// Protect sets the headers with which no other page can show, read or steer this one.
func Protect(h http.Header) {
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'")
}
