package com.darknero.neronet.ui.node

import com.darknero.neronet.R
import com.darknero.neronet.node.NodeError
import com.darknero.neronet.node.NodeErrorKind
import com.darknero.neronet.node.NodeExit
import com.darknero.neronet.node.NodeExits
import com.darknero.neronet.node.NodeMethod
import com.darknero.neronet.node.NodePhase
import com.darknero.neronet.node.NodeStatus
import com.darknero.neronet.node.NodeUiState
import com.darknero.neronet.ui.UiText
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NodeScreenModelTest {

    private fun res(id: Int, vararg args: Any) = UiText.Res(id, args.toList())

    private val ready = NodeStatus(
        phase = NodePhase.DISCONNECTED, nodeId = "pk_0123456789abcdef", account = "ada", overlay = "100.64.3.9", meshPrefix = "100.64.0.0/10",
    )

    @Test
    fun signedOutAsksForTheConsoleAddressAndOffersTheSignIn() {
        val m = nodeScreenModel(NodeUiState())
        assertTrue(m.showConsoleField)
        assertEquals(NodeAction.SIGN_IN, m.action)
        assertEquals(res(R.string.node_signin_action), m.actionLabel)
        assertTrue(m.actionEnabled)
        assertFalse(m.canSignOut)
        assertFalse(m.showExits)
        assertNull(m.code)
    }

    @Test
    fun whileTheSignInIsBeingAskedForTheButtonWaits() {
        assertFalse(nodeScreenModel(NodeUiState(busy = true)).actionEnabled)
    }

    @Test
    fun signingInShowsTheCodeAndThePageAndCanBeCancelled() {
        val m = nodeScreenModel(
            NodeUiState(status = NodeStatus(phase = NodePhase.SIGNING_IN, userCode = "ABCD-EFGH", verifyUrl = "https://c.example.com/app?code=ABCD-EFGH")),
        )
        assertEquals("ABCD-EFGH", m.code)
        assertEquals("https://c.example.com/app?code=ABCD-EFGH", m.verifyUrl)
        assertEquals(NodeAction.CANCEL_SIGN_IN, m.action)
        assertFalse(m.showConsoleField)
    }

    @Test
    fun enrollingHasNoButton() {
        val m = nodeScreenModel(NodeUiState(status = NodeStatus(phase = NodePhase.ENROLLING)))
        assertNull(m.action)
        assertEquals(res(R.string.node_enrolling_title), m.title)
    }

    @Test
    fun signedInButNotConnectedOffersConnectSignOutAndTheExits() {
        val m = nodeScreenModel(NodeUiState(status = ready))
        assertEquals(res(R.string.node_ready_title), m.title)
        assertEquals(res(R.string.node_ready_line, "ada"), m.line)
        assertEquals(NodeAction.CONNECT, m.action)
        assertTrue(m.canSignOut)
        assertTrue(m.showExits)
        assertEquals(listOf(res(R.string.node_details_account) to UiText.Plain("ada"), res(R.string.details_address) to UiText.Plain("100.64.3.9")), m.details)
    }

    @Test
    fun connectedSaysDirectRelayOrNobodyAnsweredYet() {
        fun line(st: NodeStatus) = nodeScreenModel(NodeUiState(status = st)).line
        val up = ready.copy(phase = NodePhase.CONNECTED, method = NodeMethod.UDP)
        assertEquals(res(R.string.node_connected_udp), line(up))
        assertEquals(res(R.string.node_connected_relay), line(up.copy(method = NodeMethod.RELAY)))
        assertEquals(res(R.string.node_connected_unverified), line(up.copy(unverified = true)))
        val m = nodeScreenModel(NodeUiState(status = up.copy(method = NodeMethod.RELAY)))
        assertEquals(NodeAction.DISCONNECT, m.action)
        assertEquals(res(R.string.action_disconnect), m.actionLabel)
        assertTrue(res(R.string.node_details_path) to res(R.string.node_path_relay) in m.details)
    }

    @Test
    fun connectingCanBeCancelled() {
        val m = nodeScreenModel(NodeUiState(status = ready.copy(phase = NodePhase.CONNECTING)))
        assertEquals(NodeAction.DISCONNECT, m.action)
        assertEquals(res(R.string.action_cancel), m.actionLabel)
        assertFalse(m.canSignOut)
    }

    @Test
    fun aFailedConnectionKeepsTheDeviceSignedInAndShowsTheNodesMessage() {
        val m = nodeScreenModel(NodeUiState(status = ready.copy(phase = NodePhase.FAILED, message = "no connection method worked")))
        assertEquals(res(R.string.node_failed_title), m.title)
        assertEquals(NodeAction.CONNECT, m.action)
        assertTrue(m.canSignOut)
        assertEquals("no connection method worked", m.errorDetail)
    }

    @Test
    fun aFailureTheNodeCanNameIsSaidInTheLanguageOfThePhone() {
        val lines = listOf("console_unreachable", "refused", "not_admitted", "no_path").map { failure ->
            val status = ready.copy(phase = NodePhase.FAILED, message = "in English", failure = failure)
            val m = nodeScreenModel(NodeUiState(status = status, error = NodeError(NodeErrorKind.CONNECT, "in English")))
            assertNull(m.errorDetail)
            assertEquals(NodeAction.CONNECT, m.action)
            m.line
        }
        assertEquals(4, (lines.toSet() - res(R.string.node_failed_line)).size)
    }

    @Test
    fun aFailedSignInStartsAgainFromTheAddress() {
        val m = nodeScreenModel(NodeUiState(status = NodeStatus(phase = NodePhase.FAILED, message = "the code expired, start again")))
        assertTrue(m.showConsoleField)
        assertEquals(NodeAction.SIGN_IN, m.action)
        assertEquals("the code expired, start again", m.errorDetail)
        assertFalse(m.canSignOut)
    }

    @Test
    fun everyErrorHasItsOwnWordsAndTheForceOptionComesOnlyAfterAFailedSignOut() {
        val seen = mutableSetOf<UiText?>()
        for (kind in NodeErrorKind.entries) {
            val m = nodeScreenModel(NodeUiState(status = ready, error = NodeError(kind, "detail")))
            if (kind == NodeErrorKind.UNAVAILABLE) {
                assertEquals(res(R.string.node_unavailable_title), m.title)
                assertNull(m.action)
            } else {
                assertEquals("detail", m.errorDetail)
                assertTrue("$kind", seen.add(m.error))
            }
            assertEquals(kind == NodeErrorKind.SIGN_OUT, m.forceSignOut)
        }
    }

    @Test
    fun theHomeEntryFollowsTheNode() {
        assertEquals(res(R.string.node_signin_action), nodeEntryText(NodeUiState()))
        assertEquals(res(R.string.node_entry_signing_in), nodeEntryText(NodeUiState(status = NodeStatus(phase = NodePhase.SIGNING_IN))))
        assertEquals(res(R.string.node_entry_status, res(R.string.node_entry_off)), nodeEntryText(NodeUiState(status = ready)))
        val up = ready.copy(phase = NodePhase.CONNECTED, method = NodeMethod.UDP)
        assertEquals(res(R.string.node_entry_status, res(R.string.node_path_udp)), nodeEntryText(NodeUiState(status = up)))
        assertEquals(res(R.string.node_entry_status, res(R.string.node_path_relay)), nodeEntryText(NodeUiState(status = up.copy(method = NodeMethod.RELAY))))
    }

    @Test
    fun anExitIsShownAmongTheDetails() {
        val exits = NodeExits(true, listOf(NodeExit("Home exit", "pk_exit", online = true, selected = true)))
        val m = nodeScreenModel(NodeUiState(status = ready.copy(exit = "Home exit"), exits = exits))
        assertTrue(res(R.string.node_details_exit) to UiText.Plain("Home exit") in m.details)
    }
}
