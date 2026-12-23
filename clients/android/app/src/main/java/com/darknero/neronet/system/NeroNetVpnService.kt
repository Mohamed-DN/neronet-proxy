package com.darknero.neronet.system

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.VpnService
import com.darknero.neronet.MainActivity
import com.darknero.neronet.NeroNetApplication
import com.darknero.neronet.R
import com.darknero.neronet.node.NodeException
import com.darknero.neronet.node.NodeRepository
import com.darknero.neronet.node.VpnPermissionMissing
import com.darknero.neronet.node.VpnPlan
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * The VPN of the native node (ADR 0040, Android addendum). It makes the interface the node's plan asks for, hands the
 * node its file descriptor, and lends it VpnService.protect so that the node's own sockets stay out of the tunnel.
 * The profile mode has its own VPN service ([ProfileVpnService]); the system allows one VPN at a time, and
 * says so only to other apps: between the two of them, the one that starts takes the other down ([establishFor]
 * here, [endAfterProfile] there).
 *
 * Start it with [start] after the VPN permission was given; stop it with [stop].
 */
class NeroNetVpnService : VpnService() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val nodes = NeroNetApplication.from(this).nodes
        when (intent?.action) {
            ACTION_STOP -> scope.launch {
                nodes.endNode()
                stopSelf()
            }
            else -> scope.launch {
                val since = VpnTurn.turns()
                nodes.connect(establish = { establishFor(it, since) }, protect = { fd -> protect(fd) })
                // A profile made its interface in the meantime, and the node's carries nothing any more.
                if (!VpnTurn.isOf(VpnTurn.Owner.NODE)) nodes.endNode()
                // A connection that did not come up leaves nothing running.
                if (!nodes.state.value.status.connected) {
                    VpnTurn.ended(VpnTurn.Owner.NODE)
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
    }

    /** The interface for [plan]; the descriptor is detached, so that the node owns it and closing it ends the VPN. */
    private fun establishFor(plan: VpnPlan, since: Int): Int {
        // The node was stopped before it asked for this one, if it ran.
        VpnTurn.ended(VpnTurn.Owner.NODE)
        // The permission is the system's to give: it is asked for in the app (or by the tile) before this runs.
        if (prepare(this) != null) throw VpnPermissionMissing()
        val builder = Builder()
            .setSession(getString(R.string.app_name))
            .setMtu(plan.mtu)
            .setBlocking(false)
            .setConfigureIntent(
                PendingIntent.getActivity(
                    this, 0, Intent(this, MainActivity::class.java),
                    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                ),
            )
        plan.addresses.forEach { builder.addAddress(it.address, it.bits) }
        plan.routes.forEach { builder.addRoute(it.address, it.bits) }
        plan.dnsServers.forEach { builder.addDnsServer(it) }
        plan.searchDomains.forEach { builder.addSearchDomain(it) }
        // As if the person had turned the profile off, so that its kill switch does not take the interface back.
        val endProfile = { NeroNetApplication.from(this).tunnels.disconnect() }
        val pfd = VpnTurn.take(this, VpnTurn.Owner.NODE, since, endProfile) { builder.establish() ?: throw VpnPermissionMissing() }
            ?: throw NodeException("a WireGuard profile was started in the meantime")
        return pfd.detachFd()
    }

    override fun onRevoke() {
        // Another VPN took over, or the person turned this one off in the system's settings.
        val nodes = NeroNetApplication.from(this).nodes
        scope.launch {
            nodes.endNode()
            stopSelf()
        }
        super.onRevoke()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val ACTION_STOP = "com.darknero.neronet.node.STOP"

        /** Asks the service to bring the node up (or to apply a changed exit). The VPN permission must be given. */
        fun start(context: Context) {
            context.startService(Intent(context, NeroNetVpnService::class.java))
        }

        /** A profile's interface has replaced the node's. Without a node there is nothing to do. */
        fun endAfterProfile(app: NeroNetApplication) {
            app.applicationScope.launch(Dispatchers.IO) {
                if (!VpnTurn.isOf(VpnTurn.Owner.PROFILE)) return@launch
                app.nodes.endNode()
                if (VpnTurn.isOf(VpnTurn.Owner.PROFILE)) app.stopService(Intent(app, NeroNetVpnService::class.java))
            }
        }

        fun stop(context: Context) {
            context.startService(Intent(context, NeroNetVpnService::class.java).setAction(ACTION_STOP))
        }
    }
}

private suspend fun NodeRepository.endNode() {
    disconnect()
    VpnTurn.ended(VpnTurn.Owner.NODE)
}
