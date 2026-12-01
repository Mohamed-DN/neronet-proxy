package com.darknero.neronet.node

/** An address or a route: the address text and its prefix length. */
data class Cidr(val address: String, val bits: Int) {
    override fun toString() = "$address/$bits"

    companion object {
        fun parse(text: String): Cidr? {
            val parts = text.split('/')
            if (parts.size != 2) return null
            val bits = parts[1].toIntOrNull() ?: return null
            return Cidr(parts[0], bits)
        }
    }
}

/**
 * What the interface the VpnService makes must carry, worked out from the node's status. The node routes the
 * mesh; with an exit chosen it routes everything, and the interface must then carry everything too, or the
 * person's traffic would leave beside their exit.
 */
data class VpnPlan(
    val addresses: List<Cidr>,
    val routes: List<Cidr>,
    val dnsServers: List<String>,
    val searchDomains: List<String>,
    val mtu: Int,
    val fullTunnel: Boolean,
) {
    companion object {
        /** The address mesh names are answered at (the node answers inside the interface). */
        const val MESH_DNS = "100.100.100.100"

        /** Small enough for any path: WireGuard adds 60 bytes, and mobile networks are not all 1500. */
        const val MTU = 1280

        /** The mesh domain, so that a bare device name finds the device. */
        val MESH_DOMAINS = listOf("mesh")

        /** Null while the node has no address: it is not signed in, and there is nothing to carry yet. */
        fun from(status: NodeStatus): VpnPlan? {
            val overlay = status.overlay.takeIf { it.isNotEmpty() } ?: return null
            val mesh = Cidr.parse(status.meshPrefix) ?: return null
            val full = status.exitChosen
            val routes = buildList {
                add(mesh)
                if (full) {
                    // IPv6 too: the mesh has no IPv6 on this interface, so what would go out beside the exit over
                    // IPv6 goes into the interface and is dropped there.
                    add(Cidr("0.0.0.0", 0))
                    add(Cidr("::", 0))
                }
            }
            return VpnPlan(
                addresses = listOf(Cidr(overlay, 32)),
                routes = routes,
                dnsServers = listOf(MESH_DNS),
                searchDomains = MESH_DOMAINS,
                mtu = MTU,
                fullTunnel = full,
            )
        }
    }
}
