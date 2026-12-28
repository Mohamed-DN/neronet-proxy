package com.darknero.neronet.node

/** Where the node is, in the words of the Go core (pkg/clientcore). */
enum class NodePhase {
    SIGNED_OUT, SIGNING_IN, ENROLLING, DISCONNECTED, CONNECTING, CONNECTED, FAILED;

    companion object {
        /** An unknown word is a failure: the screen then says so instead of showing a state that is not there. */
        fun parse(word: String): NodePhase = entries.firstOrNull { it.name.lowercase() == word } ?: FAILED
    }
}

/** How the packets travel: straight over UDP, or inside TLS through a relay. */
enum class NodeMethod { UDP, RELAY }

/**
 * Everything the screen shows about the node. It carries no token and no key. [verifyUrl] is the page on the
 * console where [userCode] is approved; the code is already in it.
 */
data class NodeStatus(
    val phase: NodePhase = NodePhase.SIGNED_OUT,
    val message: String = "",
    /** Why the last connection failed, in the node's words for it (clientcore.Failure); empty when unknown. */
    val failure: String = "",
    val userCode: String = "",
    val verifyUrl: String = "",
    val unverified: Boolean = false,
    val method: NodeMethod? = null,
    val overlay: String = "",
    val meshPrefix: String = "",
    val nodeId: String = "",
    val account: String = "",
    val exit: String = "",
    val exitStatus: String = "",
    /** The exit chosen is not there any more. The app waits for it, and it can always be cleared. */
    val exitGone: Boolean = false,
) {
    val connected: Boolean get() = phase == NodePhase.CONNECTED
    val signedIn: Boolean get() = nodeId.isNotEmpty() && phase != NodePhase.SIGNED_OUT
    val exitChosen: Boolean get() = exit.isNotEmpty()
}

data class NodeExit(val name: String, val nodeId: String, val online: Boolean, val selected: Boolean)

data class NodeExits(val canChoose: Boolean, val exits: List<NodeExit>)

/** A call into the node failed; [message] is the Go core's own, for the log and the detail line. */
class NodeException(message: String) : Exception(message)

/**
 * The boundary between the app and the Go node (the library made by clients/android/build-aar.sh). The
 * real one is [GoNodeEngine]; the tests use a fake, since the library's native code does not run on the JVM.
 * Every call may block and throws [NodeException]; none may be made on the main thread.
 */
interface NodeEngine {
    fun status(): NodeStatus

    /** Asks the console for a code and returns; the wait for approval goes on inside the node. */
    fun signIn()
    fun cancelSignIn()
    fun signOut(force: Boolean)

    /**
     * Brings the node up on the interface the VpnService made. The node owns [tunFd] from here (the caller
     * detached it) and closes it. Returns once the node runs on a netmap.
     */
    fun start(tunFd: Int, mtu: Int, fullTunnel: Boolean)
    fun stop()
    fun listExits(): NodeExits
    fun chooseExit(name: String)

    /** The resolvers of the network the phone is on; the node resolves names through them. */
    fun setUnderlyingDns(servers: List<String>)

    /** How the node keeps its sockets out of the tunnel (VpnService.protect); null removes it. */
    fun setProtector(protector: ((Int) -> Boolean)?)
}
