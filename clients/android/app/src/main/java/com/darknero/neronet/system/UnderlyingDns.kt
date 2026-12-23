package com.darknero.neronet.system

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import java.net.InetAddress
import java.net.UnknownHostException

/**
 * The resolvers of the network the phone is on, leaving out the VPN's own: the node resolves names (the console, the
 * relays, every name outside the mesh) through them, since Android gives an app no resolv.conf. Empty when there
 * is no network.
 */
fun underlyingDnsServers(context: Context): List<String> {
    val cm = context.getSystemService(ConnectivityManager::class.java) ?: return emptyList()
    val seen = LinkedHashSet<String>()
    for (network in cm.networksOutsideVpn()) {
        cm.getLinkProperties(network)?.dnsServers?.forEach { it.hostAddress?.let(seen::add) }
    }
    return seen.toList()
}

/**
 * The addresses of [host] as the phone's own network gives them, also while the app's VPN is up and carries nothing:
 * the system lets the app that owns the VPN use the networks beneath it. Throws UnknownHostException.
 */
fun lookUpOutsideVpn(context: Context, host: String): List<InetAddress> {
    lookUpInTest?.let { return it(host) }
    val networks = context.getSystemService(ConnectivityManager::class.java)?.networksOutsideVpn().orEmpty()
    for (network in networks) {
        try {
            return network.getAllByName(host).toList()
        } catch (e: UnknownHostException) {
            // Another network may know it, a company's Wi-Fi for one.
        }
    }
    throw UnknownHostException(host)
}

/** For the end-to-end test, which needs a name that takes long to look up. */
@Volatile
internal var lookUpInTest: ((String) -> List<InetAddress>)? = null

/**
 * The one the phone uses first, then those the system found to reach the internet, then the rest. With the app's VPN up
 * the system names only that one, so Wi-Fi then comes before a mobile network, as it does for the system.
 */
private fun ConnectivityManager.networksOutsideVpn(): List<Network> = allNetworks
    .mapNotNull { network -> getNetworkCapabilities(network)?.let { network to it } }
    .filter { (_, caps) ->
        !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }
    .sortedByDescending { (network, caps) ->
        when {
            network == activeNetwork -> 3
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) -> 2
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) -> 1
            else -> 0
        }
    }
    .map { it.first }
