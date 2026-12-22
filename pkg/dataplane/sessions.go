package dataplane

// noteSession logs what kind of handshake a peer's session came from, when it has its first one
// and whenever the kind changes.
func (d *Device) noteSession(was, is PeerStatus) {
	if d.logf == nil || is.LastHandshake.IsZero() || (!was.LastHandshake.IsZero() && was.HybridSession == is.HybridSession) {
		return
	}
	kind := "classical key exchange (X25519)"
	if is.HybridSession {
		kind = "hybrid key exchange (X25519 + ML-KEM-768)"
	}
	d.logf("[dataplane] session with peer %.8s: %s", is.PublicKey, kind)
}
