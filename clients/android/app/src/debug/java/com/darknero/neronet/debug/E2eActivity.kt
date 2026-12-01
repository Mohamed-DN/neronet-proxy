package com.darknero.neronet.debug

import android.app.Activity
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.VpnService
import android.os.Bundle
import com.darknero.neronet.NeroNetApplication
import com.darknero.neronet.node.NodePhase
import com.darknero.neronet.system.NeroNetVpnService
import com.wireguard.android.backend.GoBackend
import java.io.File
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import kotlin.concurrent.thread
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
                    NeroNetVpnService.start(this)
                    val st = waitFor(150) {
                        val s = nodes.state.value
                        s.status.connected || s.error != null
                    }
                    val s = nodes.state.value.status
                    json(st).put("phase", s.phase.name).put("method", s.method?.name ?: "").put("unverified", s.unverified)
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
            // Two Go runtimes in one process: the node's, and the WireGuard library's (loaded here for the first time).
            "coexist" -> {
                val version = GoBackend(this).version
                nodes.refresh()
                Thread.sleep(500)
                JSONObject().put("ok", version.isNotEmpty()).put("wireguard_go", version)
                    .put("node_phase", nodes.state.value.status.phase.name)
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

    private fun waitFor(seconds: Int, done: () -> Boolean): Boolean {
        val end = System.currentTimeMillis() + seconds * 1000L
        while (System.currentTimeMillis() < end) {
            if (done()) return true
            Thread.sleep(250)
        }
        return false
    }

    private fun json(reached: Boolean): JSONObject = JSONObject().put("ok", reached)
}
