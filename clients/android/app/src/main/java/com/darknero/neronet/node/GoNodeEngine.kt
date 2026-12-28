package com.darknero.neronet.node

import android.content.Context
import com.darknero.neronet.mobile.Node
import com.darknero.neronet.mobile.Protector

/**
 * The Go node (pkg/mobile, made into a library by clients/android/build-aar.sh) behind [NodeEngine]. Building it
 * loads the library's native code, which does not exist on the JVM, so nothing but the app itself reaches this class.
 * The state directory is private to the app; the key store inside it is encrypted with a secret that
 * [SecretVault] keeps wrapped by the Android Keystore.
 */
class GoNodeEngine(
    context: Context,
    consoleUrl: String,
    deviceName: String,
    secret: ByteArray,
    /** The PEM of the only CA trusted for the console and its relays; empty uses the system's roots. */
    controlCa: String = "",
) : NodeEngine {

    private val node: Node = try {
        Node(context.filesDir.resolve("node").absolutePath, consoleUrl, controlCa, deviceName, secret)
    } catch (e: Exception) {
        throw NodeException(e.message.orEmpty())
    }

    override fun status(): NodeStatus {
        val s = node.status()
        return NodeStatus(
            phase = NodePhase.parse(s.phase),
            message = s.message,
            failure = s.failure,
            userCode = s.userCode,
            verifyUrl = s.verifyURL,
            unverified = s.unverified,
            method = when (s.method) {
                "udp" -> NodeMethod.UDP
                "relay" -> NodeMethod.RELAY
                else -> null
            },
            overlay = s.overlay,
            meshPrefix = s.meshPrefix,
            nodeId = s.nodeID,
            account = s.account,
            exit = s.exit,
            exitStatus = s.exitStatus,
            exitGone = s.exitGone,
        )
    }

    override fun signIn() = call { node.signIn() }

    override fun cancelSignIn() = node.cancelSignIn()

    override fun signOut(force: Boolean) = call { node.signOut(force) }

    override fun start(tunFd: Int, mtu: Int, fullTunnel: Boolean) = call { node.start(tunFd.toLong(), mtu.toLong(), fullTunnel) }

    override fun stop() = call { node.stop() }

    override fun listExits(): NodeExits = call {
        val list = node.listExits()
        NodeExits(
            canChoose = list.canChoose,
            exits = (0 until list.size()).mapNotNull { list.at(it.toLong()) }.map {
                NodeExit(name = it.name, nodeId = it.nodeID, online = it.online, selected = it.selected)
            },
        )
    }

    override fun chooseExit(name: String) = call { node.chooseExit(name) }

    override fun setUnderlyingDns(servers: List<String>) = node.setUnderlyingDNS(servers.joinToString(","))

    override fun setProtector(protector: ((Int) -> Boolean)?) {
        node.setProtector(protector?.let { p -> Protector { fd -> p(fd.toInt()) } })
    }

    private fun <T> call(block: () -> T): T = try {
        block()
    } catch (e: Exception) {
        throw NodeException(e.message.orEmpty())
    }
}
