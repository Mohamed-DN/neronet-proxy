package com.darknero.neronet.ui.node

import com.darknero.neronet.R
import com.darknero.neronet.node.NodeErrorKind
import com.darknero.neronet.node.NodeMethod
import com.darknero.neronet.node.NodePhase
import com.darknero.neronet.node.NodeUiState
import com.darknero.neronet.ui.UiText

/** What the one button of the screen does. */
enum class NodeAction { SIGN_IN, CANCEL_SIGN_IN, CONNECT, DISCONNECT }

/**
 * What the NeroNet screen shows for a node state: the words, the one button, and which parts are there. It
 * is worked out here, without a Context, so that every state can be tested.
 */
data class NodeScreenModel(
    val title: UiText,
    val line: UiText,
    val action: NodeAction?,
    val actionLabel: UiText?,
    val actionEnabled: Boolean,
    val showConsoleField: Boolean,
    /** The code to approve and the page to approve it on, while signing in. */
    val code: String?,
    val verifyUrl: String?,
    val error: UiText?,
    val errorDetail: String?,
    /** Signed in: the person may sign this device out. [forceSignOut] when the console did not answer last time. */
    val canSignOut: Boolean,
    val forceSignOut: Boolean,
    val details: List<Pair<UiText, UiText>>,
    val showExits: Boolean,
)

fun nodeScreenModel(state: NodeUiState): NodeScreenModel {
    val st = state.status
    val error = state.error
    val signedIn = st.nodeId.isNotEmpty() && st.phase != NodePhase.SIGNED_OUT && st.phase != NodePhase.SIGNING_IN &&
        st.phase != NodePhase.ENROLLING
    val base = NodeScreenModel(
        title = UiText.Res(R.string.node_signed_out_title),
        line = UiText.Res(R.string.node_signed_out_line),
        action = NodeAction.SIGN_IN,
        actionLabel = UiText.Res(R.string.node_signin_action),
        actionEnabled = !state.busy,
        showConsoleField = true,
        code = null,
        verifyUrl = null,
        error = error?.let { errorText(it.kind) },
        errorDetail = error?.detail?.takeIf { it.isNotEmpty() },
        canSignOut = false,
        forceSignOut = error?.kind == NodeErrorKind.SIGN_OUT,
        details = emptyList(),
        showExits = false,
    )
    if (error?.kind == NodeErrorKind.UNAVAILABLE) {
        return base.copy(
            title = UiText.Res(R.string.node_unavailable_title),
            line = UiText.Res(R.string.node_error_unavailable),
            action = null,
            actionLabel = null,
            showConsoleField = false,
            error = null,
        )
    }
    return when (st.phase) {
        NodePhase.SIGNING_IN -> base.copy(
            title = UiText.Res(R.string.node_signing_in_title),
            line = UiText.Res(R.string.node_signing_in_line),
            action = NodeAction.CANCEL_SIGN_IN,
            actionLabel = UiText.Res(R.string.action_cancel),
            actionEnabled = true,
            showConsoleField = false,
            code = st.userCode.takeIf { it.isNotEmpty() },
            verifyUrl = st.verifyUrl.takeIf { it.isNotEmpty() },
        )
        NodePhase.ENROLLING -> base.copy(
            title = UiText.Res(R.string.node_enrolling_title),
            line = UiText.Res(R.string.node_enrolling_line),
            action = null,
            actionLabel = null,
            showConsoleField = false,
        )
        NodePhase.CONNECTING -> base.copy(
            title = UiText.Res(R.string.node_connecting_title),
            line = UiText.Res(R.string.node_connecting_line),
            action = NodeAction.DISCONNECT,
            actionLabel = UiText.Res(R.string.action_cancel),
            actionEnabled = true,
            showConsoleField = false,
            details = details(state),
        )
        NodePhase.CONNECTED -> base.copy(
            title = UiText.Res(R.string.node_connected_title),
            line = when {
                st.unverified -> UiText.Res(R.string.node_connected_unverified)
                st.method == NodeMethod.RELAY -> UiText.Res(R.string.node_connected_relay)
                else -> UiText.Res(R.string.node_connected_udp)
            },
            action = NodeAction.DISCONNECT,
            actionLabel = UiText.Res(R.string.action_disconnect),
            actionEnabled = true,
            showConsoleField = false,
            details = details(state),
            showExits = true,
        )
        NodePhase.DISCONNECTED, NodePhase.FAILED ->
            if (signedIn) {
                val failed = st.phase == NodePhase.FAILED
                base.copy(
                    title = UiText.Res(if (failed) R.string.node_failed_title else R.string.node_ready_title),
                    line = if (failed) {
                        UiText.Res(failedLine(st.failure))
                    } else {
                        UiText.Res(R.string.node_ready_line, listOf(st.account.ifEmpty { "NeroNet" }))
                    },
                    action = NodeAction.CONNECT,
                    actionLabel = UiText.Res(R.string.node_connect),
                    actionEnabled = !state.busy,
                    showConsoleField = false,
                    // A reason the screen says in its own words needs no English beside it.
                    errorDetail = when {
                        !failed -> base.errorDetail
                        failedLine(st.failure) == R.string.node_failed_line -> base.errorDetail ?: st.message.takeIf { it.isNotEmpty() }
                        error?.kind == NodeErrorKind.CONNECT -> null
                        else -> base.errorDetail
                    },
                    canSignOut = true,
                    details = details(state),
                    showExits = true,
                )
            } else {
                // A sign-in that failed (the code expired, was denied): the person starts again.
                base.copy(errorDetail = base.errorDetail ?: st.message.takeIf { it.isNotEmpty() })
            }
        NodePhase.SIGNED_OUT -> base
    }
}

private fun failedLine(failure: String): Int = when (failure) {
    "console_unreachable" -> R.string.node_failed_console
    "refused" -> R.string.node_failed_refused
    "not_admitted" -> R.string.node_failed_not_admitted
    "no_path" -> R.string.node_failed_no_path
    else -> R.string.node_failed_line
}

private fun errorText(kind: NodeErrorKind): UiText = UiText.Res(
    when (kind) {
        NodeErrorKind.CONSOLE_ADDRESS -> R.string.node_error_console
        NodeErrorKind.SIGN_IN -> R.string.node_error_signin
        NodeErrorKind.SIGN_OUT -> R.string.node_error_signout
        NodeErrorKind.CONNECT -> R.string.node_error_connect
        NodeErrorKind.VPN_PERMISSION -> R.string.node_error_vpn_permission
        NodeErrorKind.EXIT -> R.string.node_error_exit
        NodeErrorKind.UNAVAILABLE -> R.string.node_error_unavailable
    },
)

private fun details(state: NodeUiState): List<Pair<UiText, UiText>> {
    val st = state.status
    return buildList {
        if (st.account.isNotEmpty()) add(UiText.Res(R.string.node_details_account) to UiText.Plain(st.account))
        if (st.overlay.isNotEmpty()) add(UiText.Res(R.string.details_address) to UiText.Plain(st.overlay))
        if (st.connected && st.method != null) {
            add(
                UiText.Res(R.string.node_details_path) to UiText.Res(
                    if (st.method == NodeMethod.RELAY) R.string.node_path_relay else R.string.node_path_udp,
                ),
            )
        }
        if (st.exit.isNotEmpty()) add(UiText.Res(R.string.node_details_exit) to UiText.Plain(st.exit))
    }
}

/** The line of the home screen that leads to the NeroNet screen. */
fun nodeEntryText(state: NodeUiState): UiText {
    val st = state.status
    val signedIn = st.nodeId.isNotEmpty() && st.phase != NodePhase.SIGNED_OUT
    return when {
        st.phase == NodePhase.SIGNING_IN -> UiText.Res(R.string.node_entry_signing_in)
        !signedIn -> UiText.Res(R.string.node_signin_action)
        st.connected && st.method == NodeMethod.RELAY ->
            UiText.Res(R.string.node_entry_status, listOf(UiText.Res(R.string.node_path_relay)))
        st.connected -> UiText.Res(R.string.node_entry_status, listOf(UiText.Res(R.string.node_path_udp)))
        st.phase == NodePhase.CONNECTING ->
            UiText.Res(R.string.node_entry_status, listOf(UiText.Res(R.string.node_connecting_title)))
        else -> UiText.Res(R.string.node_entry_status, listOf(UiText.Res(R.string.node_entry_off)))
    }
}
