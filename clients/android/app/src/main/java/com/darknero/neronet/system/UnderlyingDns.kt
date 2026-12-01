package com.darknero.neronet.system

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities

/**
 * The resolvers of the network the phone is on, leaving out the VPN's own: the node resolves names (the console, the
 * relays, every name outside the mesh) through them, since Android gives an app no resolv.conf. Empty when there
 * is no network.
 */
fun underlyingDnsServers(context: Context): List<String> {
    val cm = context.getSystemService(ConnectivityManager::class.java) ?: return emptyList()
    val seen = LinkedHashSet<String>()
    for (network in cm.allNetworks) {
        val caps = cm.getNetworkCapabilities(network) ?: continue
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
        if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) continue
        cm.getLinkProperties(network)?.dnsServers?.forEach { it.hostAddress?.let(seen::add) }
    }
    return seen.toList()
}
