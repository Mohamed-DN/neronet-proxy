package com.darknero.neronet.node

import java.net.URI
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

enum class NodeErrorKind { CONSOLE_ADDRESS, SIGN_IN, SIGN_OUT, CONNECT, VPN_PERMISSION, EXIT, UNAVAILABLE }

/** Something the person is told, in the screen's words; [detail] is the node's own message, shown small. */
data class NodeError(val kind: NodeErrorKind, val detail: String = "")

data class NodeUiState(
    val consoleUrl: String = "",
    val status: NodeStatus = NodeStatus(),
    /** A command is running (the sign-in is being asked for, the node is coming up). */
    val busy: Boolean = false,
    val error: NodeError? = null,
    val exits: NodeExits? = null,
)

/** The VPN permission was not given: the system's dialog was refused, or never answered. */
class VpnPermissionMissing : Exception("the VPN permission was not given")

/**
 * The app's side of the native node: the console address, the sign-in, the connection, the exit choice. The
 * VpnService makes the interface and calls [connect]; the screen calls the rest. Every call into the node runs
 * on [io]: none may touch the main thread.
 */
class NodeRepository(
    private val create: (consoleUrl: String) -> NodeEngine,
    private val savedConsoleUrl: () -> String,
    private val saveConsoleUrl: (String) -> Unit,
    private val dnsServers: () -> List<String>,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher,
    private val pollMillis: Long = 700,
) {
    private val mutable = MutableStateFlow(NodeUiState(consoleUrl = savedConsoleUrl()))
    val state: StateFlow<NodeUiState> = mutable.asStateFlow()

    private val lock = Any()
    private var engine: NodeEngine? = null
    private var polling: Job? = null

    /** The engine, made on first use. A phone where the library cannot load says so once and stays usable otherwise. */
    private fun engine(url: String = mutable.value.consoleUrl): NodeEngine? = synchronized(lock) {
        engine?.let { return it }
        if (url.isEmpty()) return null
        return try {
            create(url).also {
                it.setUnderlyingDns(dnsServers())
                engine = it
            }
        } catch (e: Throwable) {
            // UnsatisfiedLinkError is not an Exception: a phone with no library for its processor lands here.
            if (e is VirtualMachineError) throw e
            fail(NodeError(NodeErrorKind.UNAVAILABLE, e.message.orEmpty()))
            null
        }
    }

    private fun fail(error: NodeError) = mutable.update { it.copy(error = error, busy = false) }

    fun dismissError() = mutable.update { it.copy(error = null) }

    /** The person (or the system) refused the VPN permission. */
    fun vpnPermissionDenied() = fail(NodeError(NodeErrorKind.VPN_PERMISSION))

    /** Reads the node's status now, and keeps reading while something is going on. Call it when the screen opens. */
    fun refresh() {
        scope.launch(io) {
            engine() ?: return@launch
            readStatus()
            keepPolling()
        }
    }

    private fun readStatus() {
        val e = synchronized(lock) { engine } ?: return
        val st = try {
            e.status()
        } catch (ex: NodeException) {
            return
        }
        mutable.update { it.copy(status = st) }
    }

    private fun keepPolling() {
        synchronized(lock) {
            if (polling?.isActive == true) return
            polling = scope.launch(io) {
                while (isActive) {
                    readStatus()
                    if (!isBusyPhase(mutable.value.status.phase)) break
                    delay(pollMillis)
                }
            }
        }
    }

    private fun isBusyPhase(p: NodePhase) = p == NodePhase.SIGNING_IN || p == NodePhase.ENROLLING ||
        p == NodePhase.CONNECTING || p == NodePhase.CONNECTED

    /** Starts the device-code sign-in at [rawUrl]. The code and the page to approve it show up in the status. */
    fun signIn(rawUrl: String) {
        val url = normalizeConsoleUrl(rawUrl)
        if (url == null) {
            fail(NodeError(NodeErrorKind.CONSOLE_ADDRESS))
            return
        }
        scope.launch(io) {
            mutable.update { it.copy(busy = true, error = null) }
            try {
                synchronized(lock) {
                    if (url != mutable.value.consoleUrl || engine == null) {
                        // A different console is only possible while signed out; the node of the old one is dropped.
                        engine = null
                        saveConsoleUrl(url)
                        mutable.update { it.copy(consoleUrl = url) }
                    }
                }
                val e = engine(url) ?: return@launch
                e.signIn()
                readStatus()
                keepPolling()
                mutable.update { it.copy(busy = false) }
            } catch (ex: NodeException) {
                readStatus()
                fail(NodeError(NodeErrorKind.SIGN_IN, ex.message.orEmpty()))
            }
        }
    }

    fun cancelSignIn() {
        scope.launch(io) {
            try {
                engine?.cancelSignIn()
            } catch (_: NodeException) {
                // Nothing to cancel is the same as cancelled.
            }
            readStatus()
        }
    }

    /** Signs this device out. With [force] it is forgotten here even when the console cannot be reached. */
    fun signOut(force: Boolean = false) {
        scope.launch(io) {
            val e = engine() ?: return@launch
            mutable.update { it.copy(busy = true, error = null) }
            try {
                e.signOut(force)
                mutable.update { it.copy(busy = false, exits = null) }
            } catch (ex: NodeException) {
                fail(NodeError(NodeErrorKind.SIGN_OUT, ex.message.orEmpty()))
            }
            readStatus()
        }
    }

    /**
     * Brings the node up. [establish] makes the interface for the plan and hands back its descriptor (detached:
     * the node closes it); [protect] is VpnService.protect. A node that is up is first taken down, so this is also
     * how a changed exit is applied. When the exit changed while connecting, the interface is made again once.
     */
    suspend fun connect(establish: (VpnPlan) -> Int, protect: (Int) -> Boolean) {
        val e = engine()
        if (e == null) {
            fail(NodeError(NodeErrorKind.UNAVAILABLE))
            return
        }
        mutable.update { it.copy(busy = true, error = null) }
        try {
            e.setProtector(protect)
            e.setUnderlyingDns(dnsServers())
            val phase = e.status().phase
            if (phase == NodePhase.CONNECTED || phase == NodePhase.CONNECTING) e.stop()
            var attempt = 0
            while (true) {
                val plan = VpnPlan.from(e.status()) ?: throw NodeException("this device is not signed in")
                val fd = establish(plan)
                try {
                    keepPolling()
                    e.start(fd, plan.mtu, plan.fullTunnel)
                    break
                } catch (ex: NodeException) {
                    if (attempt++ == 0 && ex.message.orEmpty().contains(EXIT_CHANGED)) continue
                    throw ex
                }
            }
            mutable.update { it.copy(busy = false) }
        } catch (ex: VpnPermissionMissing) {
            e.setProtector(null)
            fail(NodeError(NodeErrorKind.VPN_PERMISSION))
        } catch (ex: NodeException) {
            e.setProtector(null)
            fail(NodeError(NodeErrorKind.CONNECT, ex.message.orEmpty()))
        } finally {
            readStatus()
        }
    }

    /** Takes the node down (and with it the interface). Also what the system's revoking of the VPN comes to. */
    suspend fun disconnect() {
        val e = synchronized(lock) { engine } ?: return
        try {
            e.stop()
        } catch (_: NodeException) {
            // Already down.
        }
        e.setProtector(null)
        mutable.update { it.copy(busy = false) }
        readStatus()
    }

    /** Asks the console which exits this person may use. */
    fun loadExits() {
        scope.launch(io) {
            val e = engine() ?: return@launch
            try {
                val list = e.listExits()
                mutable.update { it.copy(exits = list) }
                // The list also says whether the exit chosen here is still offered.
                readStatus()
            } catch (ex: NodeException) {
                fail(NodeError(NodeErrorKind.EXIT, ex.message.orEmpty()))
            }
        }
    }

    /** Chooses the exit by name, or none with "". It applies the next time the node connects; [then] runs once it is chosen. */
    fun chooseExit(name: String, then: () -> Unit = {}) {
        scope.launch(io) {
            val e = engine() ?: return@launch
            try {
                e.chooseExit(name)
                readStatus()
                loadExits()
                then()
            } catch (ex: NodeException) {
                fail(NodeError(NodeErrorKind.EXIT, ex.message.orEmpty()))
            }
        }
    }

    companion object {
        /** What the Go core says when the exit changed under the interface that was just made for the other. */
        const val EXIT_CHANGED = "exit choice changed"
    }
}

/**
 * The console address as the person typed it, made into the one the node takes: https unless it is this phone
 * (the only plain http the node accepts), a host, no path, no trailing slash. Null when it is not usable.
 */
fun normalizeConsoleUrl(raw: String): String? {
    var text = raw.trim()
    if (text.isEmpty() || text.any { it.isWhitespace() }) return null
    if (!text.contains("://")) text = "https://$text"
    val uri = try {
        URI(text)
    } catch (e: Exception) {
        return null
    }
    val host = uri.host ?: return null
    if (uri.userInfo != null || uri.query != null || uri.fragment != null) return null
    if (!uri.path.isNullOrEmpty() && uri.path != "/") return null
    val loopback = host == "localhost" || host == "127.0.0.1"
    val scheme = uri.scheme?.lowercase()
    if (scheme != "https" && !(scheme == "http" && loopback)) return null
    val port = if (uri.port == -1) "" else ":${uri.port}"
    return "$scheme://${host.lowercase()}$port"
}
