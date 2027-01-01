package com.darknero.neronet.ui.node

import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.darknero.neronet.node.NodeExit
import com.darknero.neronet.node.NodeExits
import com.darknero.neronet.node.NodeMethod
import com.darknero.neronet.node.NodePhase
import com.darknero.neronet.node.NodeStatus
import com.darknero.neronet.node.NodeUiState
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NodeScreenTest {
    @get:Rule val rule = createComposeRule()

    private val log = mutableListOf<String>()

    private fun actions() = NodeScreenActions(
        onSignIn = { log += "signIn:$it" },
        onCancelSignIn = { log += "cancel" },
        onConnect = { log += "connect" },
        onDisconnect = { log += "disconnect" },
        onSignOut = { log += "signOut:$it" },
        onOpenApproval = { log += "open:$it" },
        onChooseExit = { log += "exit:$it" },
        onDismissError = { log += "dismiss" },
        onBack = { log += "back" },
    )

    private val ready = NodeStatus(
        phase = NodePhase.DISCONNECTED, nodeId = "pk_0123456789abcdef", account = "ada", overlay = "100.64.3.9", meshPrefix = "100.64.0.0/10",
    )

    @Test
    fun theAddressTypedIsWhatSignInGets() {
        rule.setContent { NodeScreen(NodeUiState(), actions()) }
        rule.onNodeWithText("Console address").performTextInput("console.example.com")
        rule.onNode(hasText("Sign in to NeroNet") and hasClickAction()).performClick()
        assertEquals(listOf("signIn:console.example.com"), log)
    }

    @Test
    fun theCodeIsShownWithAButtonToTheApprovalPage() {
        val status = NodeStatus(phase = NodePhase.SIGNING_IN, userCode = "ABCD-EFGH", verifyUrl = "https://c.example.com/app?code=ABCD-EFGH")
        rule.setContent { NodeScreen(NodeUiState(status = status), actions()) }
        rule.onNodeWithText("ABCD-EFGH").assertExists()
        rule.onNodeWithText("Open approval page").performClick()
        rule.onNodeWithText("Cancel").performClick()
        assertEquals(listOf("open:https://c.example.com/app?code=ABCD-EFGH", "cancel"), log)
    }

    @Test
    fun connectedShowsHowTheTunnelRunsAndDisconnects() {
        val status = ready.copy(phase = NodePhase.CONNECTED, method = NodeMethod.RELAY)
        rule.setContent { NodeScreen(NodeUiState(status = status), actions()) }
        rule.onNodeWithText("Connected through a relay: the network blocks direct connections.").assertExists()
        rule.onNodeWithText("Disconnect").performClick()
        assertEquals(listOf("disconnect"), log)
    }

    @Test
    fun signedInConnectsAndSignsOut() {
        rule.setContent { NodeScreen(NodeUiState(status = ready), actions()) }
        rule.onNodeWithText("Connect").performClick()
        rule.onNodeWithText("Sign out of NeroNet").performClick()
        assertEquals(listOf("connect", "signOut:false"), log)
    }

    @Test
    fun theExitIsChosenFromTheList() {
        val exits = NodeExits(true, listOf(NodeExit("Home exit", "pk_exit", online = true, selected = false), NodeExit("Office", "pk_off", online = false, selected = false)))
        rule.setContent { NodeScreen(NodeUiState(status = ready, exits = exits), actions()) }
        rule.onNodeWithText("Home exit").performScrollTo().performClick()
        rule.onNodeWithText("None: only the NeroNet network").performScrollTo().performClick()
        rule.onNodeWithText("Office (unreachable)").assertExists()
        assertEquals(listOf("exit:Home exit", "exit:"), log)
    }

    @Test
    fun anExitThatIsGoneCanBeClearedAlsoByWhoMayNotChoose() {
        val status = ready.copy(exit = "Home exit", exitGone = true)
        rule.setContent { NodeScreen(NodeUiState(status = status, exits = NodeExits(false, emptyList())), actions()) }
        rule.onNodeWithText("Home exit (unreachable)").assertExists()
        rule.onNodeWithText("None: only the NeroNet network").performScrollTo().performClick()
        assertEquals(listOf("exit:"), log)
    }

    @Test
    fun anExitThatIsGoneCanBeClearedWithoutTheConsole() {
        rule.setContent { NodeScreen(NodeUiState(status = ready.copy(exit = "Home exit", exitGone = true)), actions()) }
        rule.onNodeWithText("None: only the NeroNet network").performScrollTo().performClick()
        assertEquals(listOf("exit:"), log)
    }

    @Test
    fun anAdministratorWhoForbidsExitsIsSaidSo() {
        rule.setContent { NodeScreen(NodeUiState(status = ready, exits = NodeExits(false, emptyList())), actions()) }
        rule.onNodeWithText("Your administrator doesn't allow choosing an exit node.").assertExists()
    }
}
