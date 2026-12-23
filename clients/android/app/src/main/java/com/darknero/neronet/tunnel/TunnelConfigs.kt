package com.darknero.neronet.tunnel

import com.wireguard.config.Config
import com.wireguard.config.InetAddresses
import com.wireguard.config.InetEndpoint
import com.wireguard.config.InetNetwork
import com.wireguard.config.Interface
import com.wireguard.config.ParseException
import com.wireguard.config.Peer
import com.wireguard.crypto.KeyPair
import java.net.Inet4Address
import java.net.InetAddress
import java.net.UnknownHostException

/** The configurations the app brings up besides the profile itself. */
object TunnelConfigs {

    /** The routes of the blocking interface: everything, both families. */
    val BLOCK_ROUTES: List<String> = listOf("0.0.0.0/0", "::/0")

    /**
     * The kill switch's interface (ADR 0035): the device's own addresses, one peer with all routes and
     * no endpoint, so the VPN interface takes every packet and WireGuard has nowhere to send it. The peer
     * key is random and used only here; no real gateway key or endpoint is involved.
     * Per-app rules of [real] are kept, so apps outside the tunnel stay outside while it is blocked.
     */
    fun blocking(real: Config): Config {
        val source = real.`interface`
        val iface = Interface.Builder()
            .setKeyPair(source.keyPair)
            .addAddresses(source.addresses)
            .excludeApplications(source.excludedApplications)
            .includeApplications(source.includedApplications)
            .build()
        val peer = Peer.Builder()
            .setPublicKey(KeyPair().publicKey)
            .addAllowedIps(BLOCK_ROUTES.map { InetNetwork.parse(it) })
            .build()
        return Config.Builder().setInterface(iface).addPeer(peer).build()
    }

    /**
     * [config] with the per-app rules applied through the library's own include and exclude lists, which it
     * hands to VpnService.Builder (addAllowedApplication, addDisallowedApplication). A new Config is built;
     * the profile and its file are not touched. Without an active rule [config] is returned as it is.
     */
    fun withAppRules(config: Config, rules: AppRules): Config {
        if (!rules.active) return config
        val source = config.`interface`
        val builder = Interface.Builder()
            .setKeyPair(source.keyPair)
            .addAddresses(source.addresses)
            .addDnsServers(source.dnsServers)
            .addDnsSearchDomains(source.dnsSearchDomains)
        source.listenPort.ifPresent { builder.setListenPort(it) }
        source.mtu.ifPresent { builder.setMtu(it) }
        when (rules.mode) {
            AppRuleMode.INCLUDE_ONLY -> builder.includeApplications(rules.packages)
            AppRuleMode.EXCLUDE -> builder.excludeApplications(rules.packages)
            AppRuleMode.ALL -> Unit
        }
        return Config.Builder().setInterface(builder.build()).addPeers(config.peers).build()
    }

    /**
     * [config] with the address of each gateway in place of its name, found with [lookUp], which throws
     * UnknownHostException. IPv4 first, as the WireGuard app does: behind DNS64 the IPv6 answer is a translation that
     * changes with the network.
     */
    fun withAddresses(config: Config, lookUp: (String) -> List<InetAddress>): Config {
        val peers = config.peers.map { peer ->
            val endpoint = peer.endpoint.orElse(null) ?: return@map peer
            val host = endpoint.host.removePrefix("[").removeSuffix("]")
            // An address needs no network to be known: such a profile starts without one and waits.
            if (isAddress(host)) return@map peer
            val found = lookUp(host)
            val address = found.firstOrNull { it is Inet4Address } ?: found.firstOrNull() ?: throw UnknownHostException(host)
            val text = address.hostAddress.orEmpty().substringBefore('%')
            val builder = Peer.Builder()
                .setPublicKey(peer.publicKey)
                .addAllowedIps(peer.allowedIps)
                .setEndpoint(InetEndpoint.parse(if (address is Inet4Address) "$text:${endpoint.port}" else "[$text]:${endpoint.port}"))
            peer.preSharedKey.ifPresent { builder.setPreSharedKey(it) }
            peer.persistentKeepalive.ifPresent { builder.setPersistentKeepalive(it) }
            builder.build()
        }
        return Config.Builder().setInterface(config.`interface`).addPeers(peers).build()
    }

    private fun isAddress(host: String): Boolean = try {
        InetAddresses.parse(host)
        true
    } catch (e: ParseException) {
        false
    }

    /** The prefixes the interface of [config] routes into the tunnel, as written in the config. */
    fun routesOf(config: Config): List<String> =
        config.peers.flatMap { peer -> peer.allowedIps.map { it.toString() } }
}
