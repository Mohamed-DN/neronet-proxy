// Package proxy holds only the files of the server that programs carry with them: go:embed reaches no file above the
// package that names it.
package proxy

import "embed"

// ServerFiles are the Compose files a server runs from, the same ones the tests start (cmd/neronet-server).
//
//go:embed docker-compose.yml docker-compose.acme.yml docker-compose.gateway.yml docker-compose.gateway-door.yml docker-compose.gateway-wake.yml docker-compose.gateway-signed.yml docker-compose.proxy.yml docker-compose.gateway-awg.yml docker-compose.wss.yml docker-compose.downloads.yml
var ServerFiles embed.FS
