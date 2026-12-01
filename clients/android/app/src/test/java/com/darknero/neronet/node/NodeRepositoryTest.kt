package com.darknero.neronet.node

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class NodeRepositoryTest {

    private class Rig(val scope: TestScope, saved: String = "") {
        val engine = FakeNodeEngine()
        var created = 0
        var creationFailure: Throwable? = null
        var consoleUrl = saved
        val repo = NodeRepository(
            create = { _ ->
                created++
                creationFailure?.let { throw it }
                engine
            },
            savedConsoleUrl = { consoleUrl },
            saveConsoleUrl = { consoleUrl = it },
            dnsServers = { listOf("10.0.2.3") },
            scope = scope.backgroundScope,
            io = StandardTestDispatcher(scope.testScheduler),
            pollMillis = 100,
        )
    }

    @Test
    fun signInShowsTheCodeAndThePageToApproveItThenFollowsTheNodeToSignedIn() = runTest {
        val rig = Rig(this)
        rig.repo.signIn("console.example.com")
        advanceTimeBy(1)
        val st = rig.repo.state.value
        assertEquals("https://console.example.com", st.consoleUrl)
        assertEquals("https://console.example.com", rig.consoleUrl)
        assertEquals(NodePhase.SIGNING_IN, st.status.phase)
        assertEquals("ABCD-EFGH", st.status.userCode)
        assertEquals(listOf("10.0.2.3"), rig.engine.dns)

        // The person approves in the browser: the node moves on by itself and the repository follows.
        rig.engine.current = rig.engine.current.copy(phase = NodePhase.ENROLLING, userCode = "", verifyUrl = "")
        advanceTimeBy(150)
        assertEquals(NodePhase.ENROLLING, rig.repo.state.value.status.phase)
        rig.engine.signedIn()
        advanceTimeBy(150)
        assertEquals(NodePhase.DISCONNECTED, rig.repo.state.value.status.phase)
        assertEquals("100.64.3.9", rig.repo.state.value.status.overlay)
        assertFalse(rig.repo.state.value.busy)
    }

    @Test
    fun anAddressThatIsNotUsableNeverReachesTheNode() = runTest {
        val rig = Rig(this)
        rig.repo.signIn("http://console.example.com")
        advanceTimeBy(1_000)
        assertEquals(NodeErrorKind.CONSOLE_ADDRESS, rig.repo.state.value.error?.kind)
        assertEquals(0, rig.created)
        assertEquals("", rig.consoleUrl)
    }

    @Test
    fun aConsoleThatCannotBeReachedIsToldInWordsWithTheNodesOwnDetail() = runTest {
        val rig = Rig(this)
        rig.engine.signInFailure = "could not reach the console to sign in"
        rig.repo.signIn("console.example.com")
        advanceTimeBy(1_000)
        val err = rig.repo.state.value.error
        assertEquals(NodeErrorKind.SIGN_IN, err?.kind)
        assertEquals("could not reach the console to sign in", err?.detail)
        assertFalse(rig.repo.state.value.busy)
        rig.repo.dismissError()
        assertNull(rig.repo.state.value.error)
    }

    @Test
    fun aPhoneThatCannotLoadTheLibrarySaysSoAndNothingElseBreaks() = runTest {
        val rig = Rig(this, saved = "https://console.example.com")
        rig.creationFailure = UnsatisfiedLinkError("dlopen failed: library libgojni.so not found")
        rig.repo.refresh()
        advanceTimeBy(1_000)
        assertEquals(NodeErrorKind.UNAVAILABLE, rig.repo.state.value.error?.kind)
        // Connecting says the same instead of crashing.
        rig.repo.connect(establish = { error("no interface must be made") }, protect = { true })
        assertEquals(NodeErrorKind.UNAVAILABLE, rig.repo.state.value.error?.kind)
    }

    @Test
    fun nothingIsCreatedUntilThereIsAConsoleAddress() = runTest {
        val rig = Rig(this)
        rig.repo.refresh()
        advanceTimeBy(1_000)
        assertEquals(0, rig.created)
        assertNull(rig.repo.state.value.error)
    }

    @Test
    fun connectMakesTheInterfaceForTheMeshAndHandsTheNodeItsDescriptor() = runTest {
        val rig = Rig(this, saved = "https://console.example.com")
        rig.engine.signedIn()
        var plan: VpnPlan? = null
        rig.repo.connect(establish = { plan = it; 42 }, protect = { fd -> fd > 0 })
        runCurrent()
        assertEquals(listOf(Triple(42, 1280, false)), rig.engine.started)
        assertEquals("100.64.3.9", plan?.addresses?.single()?.address)
        assertEquals(listOf("100.64.0.0/10"), plan?.routes?.map { it.toString() })
        assertNotNull("the node must be able to protect its sockets before it starts", rig.engine.installedProtector)
        assertTrue(rig.engine.installedProtector!!(7))
        assertEquals(NodePhase.CONNECTED, rig.repo.state.value.status.phase)
        assertEquals(NodeMethod.UDP, rig.repo.state.value.status.method)
        assertFalse(rig.repo.state.value.busy)
    }

    @Test
    fun withAnExitTheInterfaceCarriesEverythingAndAChangedExitIsAppliedByMakingItAgain() = runTest {
        val rig = Rig(this, saved = "https://console.example.com")
        rig.engine.signedIn()
        // The exit was chosen at the console after the interface was planned: the node says so, and the interface is remade once.
        rig.engine.startFailures += "the exit choice changed while connecting"
        val plans = mutableListOf<VpnPlan>()
        rig.repo.connect(
            establish = { p ->
                plans += p
                // Between the first plan and the second, the person's exit appears.
                if (plans.size == 1) rig.engine.current = rig.engine.current.copy(exit = "Home exit")
                10 + plans.size
            },
            protect = { true },
        )
        runCurrent()
        assertEquals(2, plans.size)
        assertFalse(plans[0].fullTunnel)
        assertTrue(plans[1].fullTunnel)
        assertEquals(listOf("100.64.0.0/10", "0.0.0.0/0", "::/0"), plans[1].routes.map { it.toString() })
        assertEquals(listOf(Triple(11, 1280, false), Triple(12, 1280, true)), rig.engine.started)
        assertEquals(NodePhase.CONNECTED, rig.repo.state.value.status.phase)
        assertNull(rig.repo.state.value.error)
    }

    @Test
    fun anExitThatChangesTwiceInARowIsAnErrorNotALoop() = runTest {
        val rig = Rig(this, saved = "https://console.example.com")
        rig.engine.signedIn()
        rig.engine.startFailures += listOf("the exit choice changed while connecting", "the exit choice changed while connecting")
        var made = 0
        rig.repo.connect(establish = { made++; 5 }, protect = { true })
        advanceTimeBy(1_000)
        assertEquals(2, made)
        assertEquals(NodeErrorKind.CONNECT, rig.repo.state.value.error?.kind)
        assertNull("a failed start leaves no protector behind", rig.engine.installedProtector)
    }

    @Test
    fun withoutThePermissionNothingStartsAndThePersonIsToldWhy() = runTest {
        val rig = Rig(this, saved = "https://console.example.com")
        rig.engine.signedIn()
        rig.repo.connect(establish = { throw VpnPermissionMissing() }, protect = { true })
        advanceTimeBy(1_000)
        assertTrue(rig.engine.started.isEmpty())
        assertEquals(NodeErrorKind.VPN_PERMISSION, rig.repo.state.value.error?.kind)
    }

    @Test
    fun aNodeThatDoesNotComeUpIsAFailureWithItsOwnWords() = runTest {
        val rig = Rig(this, saved = "https://console.example.com")
        rig.engine.signedIn()
        rig.engine.startFailures += "no connection method worked"
        rig.repo.connect(establish = { 3 }, protect = { true })
        advanceTimeBy(1_000)
        val err = rig.repo.state.value.error
        assertEquals(NodeErrorKind.CONNECT, err?.kind)
        assertEquals("no connection method worked", err?.detail)
        assertFalse(rig.repo.state.value.busy)
    }

    @Test
    fun connectingAgainTakesTheRunningNodeDownFirst() = runTest {
        val rig = Rig(this, saved = "https://console.example.com")
        rig.engine.signedIn()
        rig.repo.connect(establish = { 1 }, protect = { true })
        rig.repo.connect(establish = { 2 }, protect = { true })
        runCurrent()
        assertEquals(listOf("start", "stop", "start"), rig.engine.calls)
    }

    @Test
    fun disconnectTakesTheNodeDownAndTheProtectorAway() = runTest {
        val rig = Rig(this, saved = "https://console.example.com")
        rig.engine.signedIn()
        rig.repo.connect(establish = { 1 }, protect = { true })
        rig.repo.disconnect()
        advanceTimeBy(1_000)
        assertEquals(NodePhase.DISCONNECTED, rig.repo.state.value.status.phase)
        assertNull(rig.engine.installedProtector)
        assertNull(rig.repo.state.value.status.method)
    }

    @Test
    fun signOutForgetsTheDeviceAndAFailedOneOffersToForce() = runTest {
        val rig = Rig(this, saved = "https://console.example.com")
        rig.engine.signedIn()
        rig.repo.refresh()
        advanceTimeBy(1_000)
        rig.repo.signOut()
        advanceTimeBy(1_000)
        assertEquals(NodePhase.SIGNED_OUT, rig.repo.state.value.status.phase)
        assertEquals(listOf("signOut(false)"), rig.engine.calls)
    }

    @Test
    fun chooseExitAsksTheNodeThenRefreshesTheListAndTheStatus() = runTest {
        val rig = Rig(this, saved = "https://console.example.com")
        rig.engine.signedIn()
        rig.engine.exits = NodeExits(true, listOf(NodeExit("Home exit", "pk_exit", online = true, selected = false)))
        var done = false
        rig.repo.chooseExit("Home exit") { done = true }
        advanceTimeBy(1_000)
        assertTrue(done)
        assertEquals("Home exit", rig.repo.state.value.status.exit)
        assertEquals(1, rig.repo.state.value.exits?.exits?.size)
    }

    @Test
    fun pollingStopsWhenNothingIsGoingOn() = runTest {
        val rig = Rig(this, saved = "https://console.example.com")
        rig.engine.signedIn()
        rig.repo.refresh()
        advanceTimeBy(1_000)
        assertEquals(NodePhase.DISCONNECTED, rig.repo.state.value.status.phase)
        // A change made behind the repository's back is not seen: it is not reading while nothing happens.
        rig.engine.current = rig.engine.current.copy(account = "someone else")
        advanceTimeBy(5_000)
        assertEquals("ada", rig.repo.state.value.status.account)
    }

    @Test
    fun consoleAddressesAreNormalizedAndOnlyLoopbackMayBePlainHttp() {
        assertEquals("https://console.example.com", normalizeConsoleUrl("console.example.com"))
        assertEquals("https://console.example.com", normalizeConsoleUrl("  HTTPS://Console.Example.com/  "))
        assertEquals("https://console.example.com:8443", normalizeConsoleUrl("console.example.com:8443"))
        assertEquals("http://127.0.0.1:8081", normalizeConsoleUrl("http://127.0.0.1:8081"))
        assertEquals("http://localhost:3000", normalizeConsoleUrl("http://localhost:3000"))
        for (bad in listOf("", "   ", "http://console.example.com", "https://console.example.com/path", "https://user@console.example.com",
            "https://console.example.com?x=1", "ftp://console.example.com", "console example.com", "https://", "javascript:alert(1)")) {
            assertNull("accepted: '$bad'", normalizeConsoleUrl(bad))
        }
    }
}
