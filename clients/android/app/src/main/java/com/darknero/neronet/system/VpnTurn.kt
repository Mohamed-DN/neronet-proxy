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

    /**
     * The longest wait for Android, of which a start can have two. With the 2 s for the service a very slow phone can
     * go past the 7 s after which the app calls a profile's start failed; it is then stopped again.
     */
    private const val ANDROID_MS = 3_000L

    private var owner: Owner? = null
    private var turns = 0

    /** True while the last interface is up, so that the next one replaces it. */
    private var up = false

    /**
     * Makes an interface with [establish] for [by]. A null result is a refusal and changes nothing.
     *
     * [since] is what [turns] said when the start was asked for. If the other one has had a turn after that, the start
     * is refused. A start can wait long for a gateway's name, and taking over what came up meanwhile, while that one
     * is ending this one, would leave neither.
     *
     * Android sets a VPN's routes up, and clears them away, some time after the interface came or went, and by the name
     * of the interface, which the next one gets again. Started and stopped faster than that, it still puts up and takes
     * down the ones from before while the last one runs: for seconds traffic goes beside a VPN that is called connected.
     * So this returns when Android has the new one in its list, and before one that replaces nothing the list must be
     * empty. Neither wait is longer than [ANDROID_MS].
     *
     * [onTurn] is for ending the other one. It runs at once and under the lock: after the wait the turn can be somebody
     * else's, and ending that one would leave neither.
     */
    fun <T : Any> take(context: Context, by: Owner, since: Int, onTurn: () -> Unit = {}, establish: () -> T?): T? {
        if (!synchronized(this) { up }) waitUntil { ownVpns(context).isEmpty() }
        val before = ownVpns(context)
        val made = synchronized(this) {
            if (turns != since && owner != by) return null
            establish()?.also {
                owner = by
                turns++
                up = true
                onTurn()
            }
        } ?: return null
        waitUntil { (ownVpns(context) - before).isNotEmpty() }
        return made
    }

    /** How many interfaces there have been. */
    @Synchronized
    fun turns(): Int = turns

    /** The interface of [who] is closed. Nothing happens when the other one has replaced it. */
    @Synchronized
    fun ended(who: Owner) {
        if (owner == who) up = false
    }

    @Synchronized
    fun isOf(who: Owner): Boolean = owner == who

    private fun waitUntil(done: () -> Boolean) {
        val end = System.nanoTime() + ANDROID_MS * 1_000_000
        while (!done() && System.nanoTime() < end) Thread.sleep(20)
    }

    /**
     * The app's VPN networks, each with its interface: one that replaces another can keep the network, never the
     * interface. A test puts its own in place.
     */
    internal var ownVpns: (Context) -> Set<Pair<Any, String?>> = ::listedVpns

    // Before Android 11 the system does not say whose VPN it is.
    private fun listedVpns(context: Context): Set<Pair<Any, String?>> {
        val cm = context.getSystemService(ConnectivityManager::class.java) ?: return emptySet()
        return cm.allNetworks.filter {
            val caps = cm.getNetworkCapabilities(it)
            caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
                (Build.VERSION.SDK_INT < Build.VERSION_CODES.R || caps.ownerUid == Process.myUid())
        }.mapTo(mutableSetOf()) { it to cm.getLinkProperties(it)?.interfaceName }
    }
}
