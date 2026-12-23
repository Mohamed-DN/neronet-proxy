package com.darknero.neronet.debug

import android.app.Activity
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.VpnService
import android.os.Bundle
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Log
import com.darknero.neronet.NeroNetApplication
import com.darknero.neronet.node.NodePhase
import com.darknero.neronet.system.NeroNetVpnService
import com.darknero.neronet.system.VpnTurn
import com.darknero.neronet.system.lookUpInTest
import com.darknero.neronet.tunnel.TunnelPhase
import java.io.File
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.UnknownHostException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import kotlinx.coroutines.runBlocking
import org.json.JSONObject

/**
 * The hands of the Android end-to-end test (scripts/ci/android-app-e2e.sh): debug builds only. Started by adb with
 * `--es action NAME`, it does one thing through the app's own classes (the repository, the VPN service, the
 * node), writes the answer as JSON to files/e2e/NAME.json, and finishes. The script reads the file with run-as.
 * It stands in for the person's taps, not for the app: the VPN permission is pre-granted with appops, and the
 * code is approved through the console's API as an administrator would.
 */
class E2eActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val action = intent.getStringExtra("action").orEmpty()
        val extras = intent
        val dir = File(filesDir, "e2e").apply { mkdirs() }
        thread(name = "e2e-$action") {
            val out = try {
                run(action) { extras.getStringExtra(it).orEmpty() }
            } catch (e: Throwable) {
                JSONObject().put("ok", false).put("error", e.toString())
            }
            // Written in one piece, so that the script never reads half of it.
            val tmp = File(dir, "$action.json.tmp")
            tmp.writeText(out.toString())
            tmp.renameTo(File(dir, "$action.json"))
            runOnUiThread { finish() }
        }
    }

    private fun run(action: String, arg: (String) -> String): JSONObject {
        val app = NeroNetApplication.from(this)
        val nodes = app.nodes
        return when (action) {
            "signin" -> {
                nodes.signIn(arg("console"))
                val st = waitFor(30) { nodes.state.value.status.userCode.isNotEmpty() || nodes.state.value.error != null }
                json(st).put("user_code", nodes.state.value.status.userCode).put("verify_url", nodes.state.value.status.verifyUrl)
            }
            "wait_signed_in" -> {
                nodes.refresh()
                val st = waitFor(150) {
                    val s = nodes.state.value.status
                    s.phase == NodePhase.DISCONNECTED && s.overlay.isNotEmpty() || nodes.state.value.error != null
                }
                json(st).put("node_id", nodes.state.value.status.nodeId).put("overlay", nodes.state.value.status.overlay)
            }
            "connect" -> {
                // The permission was given with appops before the test; if it was not, say so rather than ask.
                if (VpnService.prepare(this) != null) {
                    JSONObject().put("ok", false).put("error", "the VPN permission is not granted")
                } else {
                    // An error of an earlier attempt would read as the answer to this one.
                    nodes.dismissError()
                    NeroNetVpnService.start(this)
                    val st = waitFor(150) {
                        val s = nodes.state.value
                        s.status.connected || s.error != null
                    }
                    val s = nodes.state.value.status
                    json(st).put("phase", s.phase.name).put("method", s.method?.name ?: "").put("unverified", s.unverified)
                        .put("routed_ms", if (s.connected) routedAfterMs() else -1)
                        .put("error", nodes.state.value.error?.let { "${it.kind}: ${it.detail}" } ?: "")
                }
            }
            "disconnect" -> {
                NeroNetVpnService.stop(this)
                val st = waitFor(60) { nodes.state.value.status.phase == NodePhase.DISCONNECTED }
                json(st).put("phase", nodes.state.value.status.phase.name)
            }
            "status" -> {
                nodes.refresh()
                Thread.sleep(500)
                val s = nodes.state.value.status
                JSONObject().put("ok", true).put("phase", s.phase.name).put("method", s.method?.name ?: "")
                    .put("overlay", s.overlay).put("node_id", s.nodeId).put("account", s.account)
            }
            // The overlay echo of a mesh node: a mode byte 'E', then what is sent comes back.
            "probe" -> probe(arg("target"), arg("port").toInt(), arg("text"))
            "resolve" -> {
                val name = arg("name")
                try {
                    val addrs = InetAddress.getAllByName(name).mapNotNull { it.hostAddress }
                    JSONObject().put("ok", true).put("addresses", addrs.joinToString(" "))
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("error", e.toString())
                }
            }
            "vpn_networks" -> {
                val cm = getSystemService(ConnectivityManager::class.java)
                val vpns = cm.allNetworks.count { cm.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true }
                JSONObject().put("ok", true).put("count", vpns)
            }
            // An imported WireGuard profile, from a file the script puts beside the answers.
            "profile_up" -> {
                val id = app.profiles.profiles.value.firstOrNull()?.id
                    ?: app.profiles.add(File(filesDir, "e2e/profile.conf").readText())
                app.tunnels.connect(id)
                val st = waitFor(30) { app.tunnels.state.value.phase.let { it is TunnelPhase.Connected || it is TunnelPhase.Error } }
                val up = st && app.tunnels.state.value.phase is TunnelPhase.Connected
                json(up).put("phase", app.tunnels.state.value.phase.toString()).put("routed_ms", if (up) routedAfterMs() else -1)
            }
            // Off and on again with nothing in between, five times: the system may still hold the service of the last one.
            "profile_restart" -> {
                val id = app.profiles.profiles.value.first().id
                var done = 0
                while (done < 5) {
                    app.tunnels.disconnect()
                    if (!waitFor(30, 1) { app.tunnels.state.value.phase == TunnelPhase.Disconnected }) break
                    app.tunnels.connect(id)
                    if (!profileSettled(id)) break
                    done++
                }
                json(done == 5).put("done", done).put("phase", app.tunnels.state.value.phase.toString()).put("routed_ms", routedAfterMs())
            }
            // A gateway whose name nobody knows, then at once the real one. What is up when it starts has to stay up
            // meanwhile: without_vpn counts the moments in which the app had no VPN.
            "profile_unknown_name" -> {
                val good = app.profiles.profiles.value.first().id
                val bad = app.profiles.add(File(filesDir, "e2e/profile.conf").readText().replace(Regex("Endpoint = .*"), "Endpoint = no-such-gateway.invalid:51877"))
                val upBefore = app.tunnels.state.value.phase is TunnelPhase.Connected
                val cm = getSystemService(ConnectivityManager::class.java)
                var without = 0
                app.tunnels.connect(bad)
                val refused = waitFor(60, 50) {
                    if (upBefore && cm.getNetworkCapabilities(cm.activeNetwork)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) != true) without++
                    app.tunnels.state.value.phase is TunnelPhase.Error
                }
                val reason = app.tunnels.state.value.phase.toString()
                // The one that stayed up is shown again, without being asked for.
                val kept = !upBefore || waitFor(30) { app.tunnels.state.value.phase.let { it is TunnelPhase.Connected && it.profileId == good } }
                app.tunnels.connect(good)
                val up = profileSettled(good)
                app.profiles.delete(bad)
                json(refused && kept && up).put("refused", reason).put("without_vpn", without)
                    .put("phase", app.tunnels.state.value.phase.toString()).put("routed_ms", if (up) routedAfterMs() else -1)
            }
            // The node, while a profile still waits for its gateway's name: the node was asked for last and stays.
            "node_during_lookup" -> {
                val lookedUp = AtomicBoolean()
                val conf = File(filesDir, "e2e/profile.conf").readText()
                val gateway = Regex("Endpoint = (.*):").find(conf)!!.groupValues[1]
                val named = app.profiles.add(conf.replace("Endpoint = $gateway:", "Endpoint = slow-gateway.invalid:"))
                // The answer comes a second after the node is up.
                lookUpInTest = {
                    waitFor(60) { nodes.state.value.status.connected }
                    Thread.sleep(1000)
                    lookedUp.set(true)
                    listOf(java.net.InetAddress.getByName(gateway))
                }
                try {
                    app.tunnels.connect(named)
                    Thread.sleep(500)
                    NeroNetVpnService.start(this)
                    val connected = waitFor(60) { nodes.state.value.status.connected }
                    val passed = waitFor(20) { lookedUp.get() && app.tunnels.state.value.phase.let { it is TunnelPhase.Error || it is TunnelPhase.Disconnected } }
                    Thread.sleep(3000)
                    nodes.refresh()
                    Thread.sleep(500)
                    json(connected && passed).put("node", nodes.state.value.status.connected)
                        .put("profile", app.tunnels.state.value.phase.toString())
                } finally {
                    lookUpInTest = null
                    app.profiles.delete(named)
                }
            }
            // A profile is up, a switch to one with an unknown name is on its way, and the node is started: the name fails
            // when the node has the interface, and the first profile must not be shown as if it still had it.
            "node_during_failed_switch" -> {
                val good = app.profiles.profiles.value.first().id
                val bad = app.profiles.add(File(filesDir, "e2e/profile.conf").readText().replace(Regex("Endpoint = .*"), "Endpoint = no-such-gateway.invalid:51877"))
                lookUpInTest = {
                    waitFor(60) { nodes.state.value.status.connected }
                    throw UnknownHostException(it)
                }
                try {
                    app.tunnels.connect(good)
                    val up = profileSettled(good)
                    app.tunnels.connect(bad)
                    Thread.sleep(300)
                    NeroNetVpnService.start(this)
                    val connected = waitFor(60) { nodes.state.value.status.connected }
                    // Longer than the ten tries for the name, and the phase that follows from them.
                    Thread.sleep(14_000)
                    val shown = app.tunnels.state.value.phase
                    json(up && connected).put("node", nodes.state.value.status.connected)
                        .put("profile", shown is TunnelPhase.Connected).put("phase", shown.toString())
                } finally {
                    lookUpInTest = null
                    app.profiles.delete(bad)
                }
            }
            // The node has made its interface and waits for Android to list it, and a profile takes over in that time.
            "profile_during_node_start" -> {
                val id = app.profiles.profiles.value.first().id
                val listed = VpnTurn.ownVpns
                val turns = VpnTurn.turns()
                val nodeThread = AtomicReference<Thread>()
                VpnTurn.ownVpns = { context ->
                    nodeThread.compareAndSet(null, Thread.currentThread())
                    val waits = Thread.currentThread() == nodeThread.get() && VpnTurn.turns() != turns
                    if (waits && app.tunnels.state.value.phase !is TunnelPhase.Connected) emptySet() else listed(context)
                }
                try {
                    NeroNetVpnService.start(this)
                    val made = waitFor(60, 5) { VpnTurn.turns() != turns }
                    app.tunnels.connect(id)
                    val tookOver = profileSettled(id)
                    Thread.sleep(5_000)
                    nodes.refresh()
                    Thread.sleep(500)
                    json(made && tookOver).put("node", nodes.state.value.status.connected)
                        .put("profile", app.tunnels.state.value.phase is TunnelPhase.Connected)
                        .put("phase", app.tunnels.state.value.phase.toString())
                } finally {
                    VpnTurn.ownVpns = listed
                }
            }
            // The node and the profile in the same moment: one of them must be left, and carry the traffic.
            "both" -> {
                val id = app.profiles.profiles.value.first().id
                if (arg("first") == "node") NeroNetVpnService.start(this)
                app.tunnels.connect(id)
                if (arg("first") != "node") NeroNetVpnService.start(this)
                var same = 0
                var last = ""
                val settled = waitFor(60) {
                    val now = "${nodes.state.value.status.phase} ${app.tunnels.state.value.phase::class.simpleName}"
                    same = if (now == last) same + 1 else 0
                    last = now
                    same >= 20
                }
                json(settled).put("node", nodes.state.value.status.connected)
                    .put("profile", app.tunnels.state.value.phase is TunnelPhase.Connected).put("phases", last)
            }
            "profile_down" -> {
                app.tunnels.disconnect()
                val st = waitFor(30) { app.tunnels.state.value.phase == TunnelPhase.Disconnected }
                json(st).put("phase", app.tunnels.state.value.phase.toString())
            }
            "profile_status" -> {
                val stats = runBlocking { app.tunnels.stats() }
                JSONObject().put("ok", true).put("connected", app.tunnels.state.value.phase is TunnelPhase.Connected)
                    .put("rx", stats?.rxBytes ?: -1).put("tx", stats?.txBytes ?: -1)
                    .put("handshake", stats?.lastHandshakeWallMs?.values?.maxOrNull() ?: -1)
            }
            else -> JSONObject().put("ok", false).put("error", "unknown action '$action'")
        }
    }

    private fun probe(host: String, port: Int, text: String): JSONObject {
        val out = JSONObject()
        return try {
            val resolved = InetAddress.getByName(host)
            out.put("resolved", resolved.hostAddress)
            Socket().use { s ->
                s.connect(InetSocketAddress(resolved, port), 8000)
                s.soTimeout = 8000
                s.getOutputStream().write(byteArrayOf('E'.code.toByte()) + text.toByteArray())
                s.getOutputStream().flush()
                val buf = ByteArray(text.length)
                var n = 0
                while (n < buf.size) {
                    val m = s.getInputStream().read(buf, n, buf.size - n)
                    if (m < 0) break
                    n += m
                }
                val echoed = String(buf, 0, n)
                out.put("ok", echoed == text).put("echo", echoed)
            }
            out
        } catch (e: Exception) {
            out.put("ok", false).put("error", e.toString())
        }
    }

    /**
     * Android calls a VPN the app's network some time after the interface exists, and moves the app's sockets into it
     * later still, on a busy emulator by more than a second: a socket connected before that keeps the address of the
     * network beneath and gets no answer. Returns after how long a socket had the VPN's address, or -1 after 15 seconds.
     */
    private fun routedAfterMs(): Long {
        val cm = getSystemService(ConnectivityManager::class.java)
        val start = System.currentTimeMillis()
        var named = -1L
        val routed = waitFor(15, 50) {
            val network = cm.activeNetwork
            if (cm.getNetworkCapabilities(network)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) != true) return@waitFor false
            if (named < 0) named = System.currentTimeMillis() - start
            val link = cm.getLinkProperties(network) ?: return@waitFor false
            val own = link.linkAddresses.map { it.address }
            val inside = link.routes.map { it.destination.address }.firstOrNull { it is Inet4Address && it !in own }
            inside != null && sourceTowards(inside) in own
        }
        val took = System.currentTimeMillis() - start
        Log.i("NeroNetE2e", "the VPN was the app's network after $named ms, its sockets were in it after ${if (routed) took else -1} ms")
        return if (routed) took else -1
    }

    /** The address a new socket gets for [target]. Connecting a datagram socket sends nothing. */
    private fun sourceTowards(target: InetAddress): InetAddress? {
        val fd = Os.socket(OsConstants.AF_INET, OsConstants.SOCK_DGRAM, 0)
        return try {
            Os.connect(fd, target, 9)
            (Os.getsockname(fd) as? InetSocketAddress)?.address
        } catch (e: ErrnoException) {
            null
        } finally {
            Os.close(fd)
        }
    }

    private fun profileSettled(id: String): Boolean {
        val tunnels = NeroNetApplication.from(this).tunnels
        waitFor(30, 20) { tunnels.state.value.phase.let { it is TunnelPhase.Connected && it.profileId == id || it is TunnelPhase.Error } }
        return tunnels.state.value.phase.let { it is TunnelPhase.Connected && it.profileId == id }
    }

    private fun waitFor(seconds: Int, everyMs: Long = 250, done: () -> Boolean): Boolean {
        val end = System.currentTimeMillis() + seconds * 1000L
        while (System.currentTimeMillis() < end) {
            if (done()) return true
            Thread.sleep(everyMs)
        }
        return false
    }

    private fun json(reached: Boolean): JSONObject = JSONObject().put("ok", reached)
}
