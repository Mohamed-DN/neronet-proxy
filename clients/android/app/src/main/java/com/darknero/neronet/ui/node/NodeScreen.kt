package com.darknero.neronet.ui.node

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.darknero.neronet.R
import com.darknero.neronet.node.NodeExits
import com.darknero.neronet.node.NodeUiState
import com.darknero.neronet.ui.resolve

/** What the screen can ask for. The screen holds no node: the caller turns each of these into a call. */
data class NodeScreenActions(
    val onSignIn: (consoleUrl: String) -> Unit,
    val onCancelSignIn: () -> Unit,
    val onConnect: () -> Unit,
    val onDisconnect: () -> Unit,
    val onSignOut: (force: Boolean) -> Unit,
    val onOpenApproval: (url: String) -> Unit,
    val onChooseExit: (name: String) -> Unit,
    val onDismissError: () -> Unit,
    val onBack: (() -> Unit)?,
)

/** "Accedi con NeroNet": the console address, the code to approve, then connect, disconnect and the exit. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NodeScreen(state: NodeUiState, actions: NodeScreenActions, modifier: Modifier = Modifier) {
    val model = nodeScreenModel(state)
    var address by rememberSaveable { mutableStateOf(state.consoleUrl) }
    Column(modifier.fillMaxSize()) {
        TopAppBar(
            title = { Text(stringResource(R.string.node_screen_title)) },
            navigationIcon = {
                actions.onBack?.let { back ->
                    IconButton(onClick = back) {
                        Icon(Icons.Filled.ArrowBack, contentDescription = stringResource(R.string.action_back))
                    }
                }
            },
        )
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(model.title.resolve(), style = MaterialTheme.typography.headlineSmall)
            Text(model.line.resolve(), style = MaterialTheme.typography.bodyLarge)

            if (model.showConsoleField) {
                OutlinedTextField(
                    value = address,
                    onValueChange = {
                        address = it
                        if (state.error != null) actions.onDismissError()
                    },
                    label = { Text(stringResource(R.string.node_console_label)) },
                    placeholder = { Text(stringResource(R.string.node_console_hint)) },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            model.code?.let { code ->
                val spoken = stringResource(R.string.node_code_description, code.toList().joinToString(" "))
                Text(
                    code,
                    style = MaterialTheme.typography.displaySmall,
                    fontFamily = FontFamily.Monospace,
                    letterSpacing = 4.sp,
                    modifier = Modifier.fillMaxWidth().semantics { contentDescription = spoken },
                )
            }
            model.verifyUrl?.let { url ->
                Button(
                    onClick = { actions.onOpenApproval(url) },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                ) { Text(stringResource(R.string.node_open_approval)) }
            }

            model.error?.let {
                Text(it.resolve(), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
            }
            model.errorDetail?.let {
                Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
            }

            val action = model.action
            val label = model.actionLabel
            if (action != null && label != null) {
                val onClick = {
                    when (action) {
                        NodeAction.SIGN_IN -> actions.onSignIn(address)
                        NodeAction.CANCEL_SIGN_IN -> actions.onCancelSignIn()
                        NodeAction.CONNECT -> actions.onConnect()
                        NodeAction.DISCONNECT -> actions.onDisconnect()
                    }
                }
                val modifierBtn = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                if (action == NodeAction.CANCEL_SIGN_IN || (action == NodeAction.DISCONNECT && !state.status.connected)) {
                    OutlinedButton(onClick = onClick, enabled = model.actionEnabled, modifier = modifierBtn) { Text(label.resolve()) }
                } else {
                    Button(onClick = onClick, enabled = model.actionEnabled, modifier = modifierBtn) { Text(label.resolve()) }
                }
            }

            if (model.details.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    model.details.forEach { (name, value) ->
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text(name.resolve(), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Text(value.resolve(), style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                }
            }

            if (model.showExits) {
                ExitChoice(state, actions.onChooseExit)
            }

            if (model.canSignOut) {
                Spacer(Modifier.height(8.dp))
                TextButton(onClick = { actions.onSignOut(model.forceSignOut) }, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(stringResource(if (model.forceSignOut) R.string.node_sign_out_anyway else R.string.node_sign_out))
                }
            }
        }
    }
}

/** The exits this person may use: none, or one of them. A choice applies at the next connection. */
@Composable
private fun ExitChoice(state: NodeUiState, onChoose: (String) -> Unit) {
    val gone = state.status.exit.takeIf { state.status.exitGone }.orEmpty()
    val exits = state.exits ?: if (gone.isEmpty()) return else NodeExits(canChoose = true, exits = emptyList())
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(stringResource(R.string.node_exit_title), style = MaterialTheme.typography.titleMedium)
        if (!exits.canChoose || exits.exits.isEmpty()) {
            Text(
                stringResource(if (exits.canChoose) R.string.node_exit_none_offered else R.string.node_exit_not_allowed),
                style = MaterialTheme.typography.bodyMedium,
            )
            if (gone.isEmpty()) return
        }
        Text(stringResource(R.string.node_exit_line), style = MaterialTheme.typography.bodyMedium)
        val chosen = exits.exits.firstOrNull { it.selected }?.name ?: gone
        ExitRow(stringResource(R.string.node_exit_no_exit), selected = chosen.isEmpty(), enabled = true) { onChoose("") }
        if (gone.isNotEmpty() && exits.exits.none { it.name == gone }) {
            ExitRow(stringResource(R.string.node_exit_offline, gone), selected = true, enabled = false) {}
        }
        if (!exits.canChoose) return
        exits.exits.forEach { exit ->
            val label = if (exit.online) exit.name else stringResource(R.string.node_exit_offline, exit.name)
            ExitRow(label, selected = exit.name == chosen, enabled = exit.online || exit.name == chosen) { onChoose(exit.name) }
        }
    }
}

@Composable
private fun ExitRow(label: String, selected: Boolean, enabled: Boolean, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp)
            .clickable(enabled = enabled, role = Role.RadioButton, onClick = onClick),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = selected, onClick = null, enabled = enabled)
        Text(label, modifier = Modifier.padding(start = 12.dp), style = MaterialTheme.typography.bodyLarge)
    }
}
