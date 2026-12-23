package com.darknero.neronet.tunnel

import android.content.Context
import android.net.VpnService
import android.os.Build
import android.system.OsConstants
import com.darknero.neronet.mobile.Mobile
import com.darknero.neronet.mobile.Profile
import com.darknero.neronet.mobile.Protector
import com.darknero.neronet.system.ProfileVpnService
import com.darknero.neronet.system.VpnTurn
import com.darknero.neronet.system.lookUpOutsideVpn
import com.wireguard.android.backend.BackendException
import com.wireguard.android.backend.BackendException.Reason
import com.wireguard.config.Config
import java.net.InetAddress
import java.net.UnknownHostException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

/**
 * WireGuard profiles behind [TunnelEngine], on the wireguard-go inside the app's own Go library (pkg/mobile).
 *
 * The WireGuard library's GoBackend does the same with a native library of its own, but that is a second Go runtime in
 * the process, and two of them corrupt each other on Android: both keep their state in the same thread-local slot. So
 * only its Java classes are used (reading a profile, the reasons of a failure), and libwg-go.so is left out of the APK.
 * One tunnel at a time, as with GoBackend; but the one before stays up until the new interface has replaced it.
 */
class GoTunnelEngine(
    private val context: Context,
    /** The system started the VPN by itself. */
    alwaysOn: () -> Unit,
    /** A profile's interface is up, and has replaced any other of this app. */
    private val tookOver: () -> Unit,
) : TunnelEngine {

    private class Running(val id: String, val config: Config, val profile: Profile)

    // Guarded by lock: the engine's own thread and the service's onDestroy both take a tunnel down.
    private val lock = Any()
    private var running: Running? = null

    // Every call runs here, one at a time.
    private val backendThread = Dispatchers.IO.limitedParallelism(1)

    @Volatile
    private var listener: ((String, Boolean) -> Unit)? = null

    init {
        ProfileVpnService.onAlwaysOn = alwaysOn
        ProfileVpnService.onGone = { takeDown() }
    }

    override fun setListener(listener: (profileId: String, up: Boolean) -> Unit) {
        this.listener = listener
    }

    override suspend fun up(profileId: String, config: Config) = withContext(backendThread) {
        if (synchronized(lock) { running?.let { it.id == profileId && it.config === config } } == true) return@withContext
        try {
            start(profileId, config)
        } catch (e: Exception) {
            if (synchronized(lock) { running } == null) ProfileVpnService.stop()
            throw e
        }
    }

    // Same call as up: it replaces the running interface with this one.
    override suspend fun block(profileId: String, config: Config) = up(profileId, config)

    override suspend fun down(profileId: String) = withContext(backendThread) {
        if (synchronized(lock) { running?.id } == profileId) {
            takeDown()
            ProfileVpnService.stop()
        }
    }

    override fun running(): String? = synchronized(lock) { running?.id }

    override suspend fun stats(profileId: String): TunnelStats? = withContext(backendThread) {
        val peers = synchronized(lock) {
            val now = running?.takeIf { it.id == profileId } ?: return@withContext null
            val stats = now.profile.stats()
            (0 until stats.size()).mapNotNull { stats.at(it) }
        }
        TunnelStats(
            rxBytes = peers.sumOf { it.rxBytes },
            txBytes = peers.sumOf { it.txBytes },
            lastHandshakeWallMs = peers.associate { it.publicKey to it.lastHandshakeMs },
        )
    }

    /**
     * Takes the running tunnel down, tells the listener, and returns it; null when none runs. [replaced] when a newer
     * interface of the engine's is already up.
     */
    private fun takeDown(replaced: Boolean = false): Running? {
        val was = synchronized(lock) {
            running.also {
                running = null
                it?.profile?.stop()
            }
        } ?: return null
        if (!replaced) VpnTurn.ended(VpnTurn.Owner.PROFILE)
        listener?.invoke(was.id, false)
        return was
    }

    /**
     * Whatever runs keeps running until the new interface is there, so that a drop that is being blocked stays blocked
     * while the gateway's name is looked up, however long that takes.
     */
    private suspend fun start(profileId: String, config: Config, since: Int = VpnTurn.turns()) {
        // Loads the Go library; the VPN permission and the interface are not worth asking for without it.
        try {
            Mobile.touch()
        } catch (e: LinkageError) {
            throw BackendException(Reason.GO_ACTIVATION_ERROR_CODE, -1).initCause(e)
        }
        if (VpnService.prepare(context) != null) throw BackendException(Reason.VPN_NOT_AUTHORIZED)
        val service = try {
            withTimeout(SERVICE_START_MS) { ProfileVpnService.start(context) }
        } catch (e: TimeoutCancellationException) {
            ProfileVpnService.giveUp(context)
            throw BackendException(Reason.UNABLE_TO_START_VPN).initCause(e)
        }
        val settings = withAddresses(config).toWgUserspaceString()
        val tun = VpnTurn.take(context, VpnTurn.Owner.PROFILE, since) { service.interfaceFor("nn_$profileId", config).establish() }
        if (tun == null) {
            // The node was started in the meantime: what ran here has lost its interface to it.
            if (!VpnTurn.isOf(VpnTurn.Owner.PROFILE)) takeDown()
            throw BackendException(Reason.TUN_CREATION_ERROR)
        }
        val before = takeDown(replaced = true)
        val profile = try {
            // The descriptor is the library's from here, also when it cannot start.
            Mobile.startProfile(tun.detachFd().toLong(), settings, Protector { fd -> service.protect(fd.toInt()) })
        } catch (e: Exception) {
            VpnTurn.ended(VpnTurn.Owner.PROFILE)
            val failure = BackendException(Reason.GO_ACTIVATION_ERROR_CODE, -1).initCause(e)
            // The interface went with it. What ran before comes back: it can be the one that blocks traffic.
            try {
                if (before != null) start(before.id, before.config, since)
            } catch (again: Exception) {
                failure.addSuppressed(again)
            }
            throw failure
        }
        synchronized(lock) { running = Running(profileId, config, profile) }
        if (!VpnTurn.isOf(VpnTurn.Owner.PROFILE)) {
            // The node made its interface in the meantime, and this one carries nothing any more.
            takeDown()
            throw BackendException(Reason.UNABLE_TO_START_VPN)
        }
        listener?.invoke(profileId, true)
        tookOver()
    }

    /** [config] with addresses in place of the gateways' names, looked up outside the tunnel. */
    private suspend fun withAddresses(config: Config): Config {
        repeat(DNS_TRIES - 1) {
            try {
                return TunnelConfigs.withAddresses(config) { lookUpOutsideVpn(context, it) }
            } catch (e: UnknownHostException) {
                delay(DNS_RETRY_MS)
            }
        }
        try {
            return TunnelConfigs.withAddresses(config) { lookUpOutsideVpn(context, it) }
        } catch (e: UnknownHostException) {
            throw BackendException(Reason.DNS_RESOLUTION_FAILURE, e.message.orEmpty()).initCause(e)
        }
    }

    private fun ProfileVpnService.interfaceFor(session: String, config: Config): VpnService.Builder {
        val builder = this.Builder()
            .setSession(session)
            .setMtu(config.`interface`.mtu.orElse(DEFAULT_MTU))
            .setBlocking(false)
        config.`interface`.excludedApplications.forEach { builder.addDisallowedApplication(it) }
        config.`interface`.includedApplications.forEach { builder.addAllowedApplication(it) }
        config.`interface`.addresses.forEach { builder.addAddress(it.address, it.mask) }
        config.`interface`.dnsServers.forEach { server: InetAddress -> builder.addDnsServer(server) }
        config.`interface`.dnsSearchDomains.forEach { builder.addSearchDomain(it) }
        val routes = config.peers.flatMap { it.allowedIps }
        routes.forEach { builder.addRoute(it.address, it.mask) }
        // A profile that takes everything through one gateway leaves no family a way beside the tunnel. Any other one
        // only takes its own routes, so a family it does not mention stays usable.
        if (config.peers.size != 1 || routes.none { it.mask == 0 }) {
            builder.allowFamily(OsConstants.AF_INET)
            builder.allowFamily(OsConstants.AF_INET6)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) builder.setMetered(false)
        setUnderlyingNetworks(null)
        return builder
    }

    private companion object {
        const val DEFAULT_MTU = 1280
        const val SERVICE_START_MS = 2_000L
        const val DNS_TRIES = 10
        const val DNS_RETRY_MS = 1_000L
    }
}
