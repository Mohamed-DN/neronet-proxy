package com.darknero.neronet.system

import android.content.Context
import android.content.Intent
import android.net.VpnService
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi

/**
 * The VPN of an imported WireGuard profile. The interface and the tunnel are
 * [com.darknero.neronet.tunnel.GoTunnelEngine]'s; this is only the service the system wants behind them.
 */
class ProfileVpnService : VpnService() {

    override fun onCreate() {
        super.onCreate()
        current.complete(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // After stop() the system keeps the service for as long as it is bound to it, and a start that comes in that time
        // reaches the same one, without onCreate.
        current.complete(this)
        // The app names the service when it starts it. The system's always-on VPN, and a restart after the process
        // ended, do not.
        if (intent?.component?.packageName != packageName) onAlwaysOn?.invoke()
        return START_STICKY
    }

    override fun onDestroy() {
        // Another VPN took over, or it was turned off in the system's settings.
        // After stop() there is nothing left to do here, and a new service may already be on its way.
        if (live() === this) {
            current = CompletableDeferred()
            onGone?.invoke()
        }
        super.onDestroy()
    }

    companion object {
        @Volatile
        private var current = CompletableDeferred<ProfileVpnService>()

        /** Told when the system starts the service by itself. */
        @Volatile
        var onAlwaysOn: (() -> Unit)? = null

        /** Told when the service ends, with a tunnel or without. */
        @Volatile
        var onGone: (() -> Unit)? = null

        /** Starts the service if it does not run and returns it. The VPN permission must be given. */
        suspend fun start(context: Context): ProfileVpnService {
            val service = current
            if (live() == null) context.startService(Intent(context, ProfileVpnService::class.java))
            return service.await()
        }

        /** After a start that was not answered in time: whatever still comes of it is not wanted. */
        fun giveUp(context: Context) {
            context.stopService(Intent(context, ProfileVpnService::class.java))
        }

        fun stop() {
            val service = live() ?: return
            current = CompletableDeferred()
            service.stopSelf()
        }

        @OptIn(ExperimentalCoroutinesApi::class)
        private fun live(): ProfileVpnService? = current.let { if (it.isCompleted) it.getCompleted() else null }
    }
}
