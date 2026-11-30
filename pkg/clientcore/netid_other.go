//go:build !linux

package clientcore

// hostNetworkID: the other platforms name their networks when their own phases start; until then the app
// remembers nothing about a network there and walks the order every time.
func hostNetworkID() string { return "" }
