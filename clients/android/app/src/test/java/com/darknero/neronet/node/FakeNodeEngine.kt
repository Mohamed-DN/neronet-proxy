package com.darknero.neronet.node

/** Stands in for the Go node: records calls, and moves through the phases the way the node does. */
class FakeNodeEngine : NodeEngine {
    var current = NodeStatus()
    val calls = mutableListOf<String>()
    var signInFailure: String? = null
    var startFailures = mutableListOf<String>()
    var exits = NodeExits(canChoose = true, exits = emptyList())
    var installedProtector: ((Int) -> Boolean)? = null
    var dns: List<String> = emptyList()
    val started = mutableListOf<Triple<Int, Int, Boolean>>()

    /** What start does to the status on success. */
    var onStart: (NodeStatus) -> NodeStatus = { it.copy(phase = NodePhase.CONNECTED, method = NodeMethod.UDP) }

    override fun status() = current

    override fun signIn() {
        calls += "signIn"
        signInFailure?.let { throw NodeException(it) }
        current = current.copy(phase = NodePhase.SIGNING_IN, userCode = "ABCD-EFGH", verifyUrl = "https://console.example.com/app?code=ABCD-EFGH")
    }

    override fun cancelSignIn() {
        calls += "cancelSignIn"
        current = current.copy(phase = NodePhase.SIGNED_OUT, userCode = "", verifyUrl = "")
    }

    override fun signOut(force: Boolean) {
        calls += "signOut($force)"
        current = NodeStatus()
    }

    override fun start(tunFd: Int, mtu: Int, fullTunnel: Boolean) {
        calls += "start"
        started += Triple(tunFd, mtu, fullTunnel)
        if (startFailures.isNotEmpty()) throw NodeException(startFailures.removeAt(0))
        current = onStart(current)
    }

    override fun stop() {
        calls += "stop"
        if (current.phase == NodePhase.CONNECTED || current.phase == NodePhase.CONNECTING) {
            current = current.copy(phase = NodePhase.DISCONNECTED, method = null)
        }
    }

    override fun listExits() = exits

    override fun chooseExit(name: String) {
        calls += "chooseExit($name)"
        current = current.copy(exit = name)
    }

    override fun setUnderlyingDns(servers: List<String>) {
        dns = servers
    }

    override fun setProtector(protector: ((Int) -> Boolean)?) {
        this.installedProtector = protector
    }

    /** A signed-in phone, as the node reports it once enrolled. */
    fun signedIn(account: String = "ada") {
        current = NodeStatus(
            phase = NodePhase.DISCONNECTED, nodeId = "pk_0123456789abcdef", account = account,
            overlay = "100.64.3.9", meshPrefix = "100.64.0.0/10",
        )
    }
}
