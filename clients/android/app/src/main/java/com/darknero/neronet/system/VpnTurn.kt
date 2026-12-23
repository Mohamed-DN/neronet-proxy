package com.darknero.neronet.system

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Process

/**
 * Which of the app's two VPNs made the interface last. Android tells an app that another one took its VPN over, but
 * not that its own second service did, so the one that was replaced finds out here. The interface is made under the
 * same lock: whoever is named has the one that carries the traffic.
 */
object VpnTurn {
    enum class Owner { NODE, PROFILE }

    private const val OLD_VPN_MS = 3_000L

    private var owner: Owner? = null

    /** True while the last interface is up, so that the next one replaces it. */
    private var up = false

    /**
     * Makes an interface with [establish] for [by]. A null result is a refusal and changes nothing.
     *
     * When there is none to replace, Android may still be clearing up after the last one. It does that by the name of
     * the interface, and the new one gets the same name: it then ends up without its address, connected and useless.
     * So the old network has to be gone first.
     */
    fun <T : Any> take(context: Context, by: Owner, establish: () -> T?): T? {
        if (!synchronized(this) { up }) awaitOldVpnGone(context)
        return synchronized(this) {
            establish()?.also {
                owner = by
                up = true
            }
        }
    }

    /** The interface of [who] is closed. Nothing happens when the other one has replaced it. */
    @Synchronized
    fun ended(who: Owner) {
        if (owner == who) up = false
    }

    @Synchronized
    fun isOf(who: Owner): Boolean = owner == who

    private fun awaitOldVpnGone(context: Context) {
        val cm = context.getSystemService(ConnectivityManager::class.java) ?: return
        val end = System.nanoTime() + OLD_VPN_MS * 1_000_000
        while (System.nanoTime() < end && cm.hasOwnVpn()) Thread.sleep(20)
    }

    // Before Android 11 the system does not say whose VPN it is.
    private fun ConnectivityManager.hasOwnVpn(): Boolean = allNetworks.any {
        val caps = getNetworkCapabilities(it)
        caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
            (Build.VERSION.SDK_INT < Build.VERSION_CODES.R || caps.ownerUid == Process.myUid())
    }
}
