package com.darknero.neronet

import android.app.Application
import android.content.Context
import android.content.pm.ApplicationInfo
import android.os.Build
import java.io.File
import com.darknero.neronet.node.GoNodeEngine
import com.darknero.neronet.node.NodeEngine
import com.darknero.neronet.node.NodeRepository
import com.darknero.neronet.node.SecretVault
import com.darknero.neronet.system.ConnectionNotifier
import com.darknero.neronet.system.NeroNetVpnService
import com.darknero.neronet.system.underlyingDnsServers
import com.darknero.neronet.tunnel.Clock
import com.darknero.neronet.tunnel.GoTunnelEngine
import com.darknero.neronet.tunnel.SystemClockSource
import com.darknero.neronet.tunnel.TunnelEngine
import com.darknero.neronet.tunnel.TunnelConfigs
import com.darknero.neronet.tunnel.TunnelRepository
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.Dispatchers.IO

/**
 * The app graph. The tunnel engine is built on first use of [tunnels] and loads the Go library, which does
 * not exist on the JVM, on its first start: unit tests replace [createEngine] and never reach it.
 */
open class NeroNetApplication : Application() {

    val applicationScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    lateinit var settings: SettingsStore
        private set
    lateinit var profiles: ProfileRepository
        private set

    val tunnels: TunnelRepository by lazy {
        TunnelRepository(
            engine = createEngine(),
            profileLookup = { id -> profiles.profile(id) },
            clock = clock,
            scope = applicationScope,
            configFor = { id, profile -> TunnelConfigs.withAppRules(profile.config, settings.appRules(id)) },
            killSwitchFor = { id ->
                profiles.summary(id)?.let { settings.killSwitch(id, default = it.isFullTunnel) } ?: false
            },
        )
    }

    /**
     * The native node ("Accedi con NeroNet"): signs in by code and runs the node in the app's own VPN service. Its Go
     * library is loaded on first use, and a phone that cannot load it says so on the screen. Profile mode runs on the
     * same library: one process can hold only one Go runtime.
     */
    val nodes: NodeRepository by lazy {
        NodeRepository(
            create = { url -> createNodeEngine(url) },
            savedConsoleUrl = { settings.nodeConsoleUrl },
            saveConsoleUrl = { settings.nodeConsoleUrl = it },
            dnsServers = { underlyingDnsServers(this) },
            scope = applicationScope,
            io = IO,
        )
    }

    private val clock: Clock = SystemClockSource

    override fun onCreate() {
        super.onCreate()
        settings = SettingsStore(getSharedPreferences(SettingsStore.PREFS_NAME, Context.MODE_PRIVATE))
        profiles = ProfileRepository(ProfileStore(File(filesDir, "profiles")), settings)
        ConnectionNotifier(this, tunnels, profiles, applicationScope).start()
    }

    /** The Go node, for the console at [url]. Tests replace it: the library's native code does not run on the JVM. */
    protected open fun createNodeEngine(url: String): NodeEngine =
        GoNodeEngine(
            this, url, Build.MODEL.orEmpty().ifBlank { "Android" },
            SecretVault(File(filesDir, "node-secret.bin")).secret(), debugControlCa(),
        )

    /**
     * A debuggable build (never a release) trusts the CA in files/e2e-ca.pem, if there is one: the end-to-end test
     * (scripts/ci/android-app-e2e.sh) runs a console of its own, signed by a CA of its own.
     */
    private fun debugControlCa(): String {
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) return ""
        val file = File(filesDir, "e2e-ca.pem")
        return if (file.isFile) file.readText() else ""
    }

    protected open fun createEngine(): TunnelEngine =
        GoTunnelEngine(
            this,
            alwaysOn = { tunnels.alwaysOnStarted(settings.lastProfileId) },
            tookOver = { NeroNetVpnService.endAfterProfile(this) },
        )

    companion object {
        fun from(context: Context): NeroNetApplication = context.applicationContext as NeroNetApplication
    }
}
