package com.darknero.neronet.system

/**
 * Which of the app's two VPNs made the interface last. Android tells an app that another one took its VPN over, but
 * not that its own second service did, so the one that was replaced finds out here. The interface is made under the
 * same lock: whoever is named has the one that carries the traffic.
 */
object VpnTurn {
    enum class Owner { NODE, PROFILE }

    private var owner: Owner? = null

    /** Makes an interface with [establish] for [by]. A null result is a refusal and changes nothing. */
    @Synchronized
    fun <T : Any> take(by: Owner, establish: () -> T?): T? = establish()?.also { owner = by }

    @Synchronized
    fun isOf(who: Owner): Boolean = owner == who
}
