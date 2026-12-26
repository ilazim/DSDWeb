// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import android.content.ClipboardManager
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp

@Composable
internal fun ConnectionPage(state: ListeningState, saved: SavedAuthorizations?, invite: String, origin: String, theme: AppTheme, onTheme: (AppTheme) -> Unit,
    inputError: String, mode: ConnectionMode?, onInvite: (String) -> Unit, onPaste: (String) -> Unit, onOrigin: (String) -> Unit,
    onStart: () -> Unit, onScan: () -> Unit, onSaved: (SavedReceiver) -> Unit, onCancel: () -> Unit) {
    val context = LocalContext.current
    val feedback = Modifier.semantics { liveRegion = LiveRegionMode.Polite }
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding()) {
            FieldTopBar(theme, onTheme)
            Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 18.dp),
                verticalArrangement = Arrangement.spacedBy(17.dp)) {
                if (state.active) {
                    FieldHeading(if (state.reconnecting) "Reconnecting" else "Connecting", state.receiver.takeIf { it.isNotBlank() })
                    FieldPanel {
                        PanelBar("Receiver connection")
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            LinearProgressIndicator(Modifier.fillMaxWidth())
                            FieldNote(state.status, feedback)
                            FieldKey(if (state.reconnecting) "Stop reconnecting" else "Cancel connection", onClick = onCancel)
                        }
                    }
                } else {
                    FieldHeading("Connect to a receiver", "Choose saved access or add a receiver with an invite.")
                    if (state.status != INITIAL_CONNECTION_STATUS) FieldNote(state.status, feedback)
                    FieldRule("Saved access")
                    FieldPanel {
                        when {
                            saved == null -> FieldNote("Checking saved access…", Modifier.padding(12.dp))
                            saved.receivers.isEmpty() -> FieldNote("No saved receivers. Use an invite to add your first receiver.", Modifier.padding(12.dp))
                        }
                        if (saved?.storageUnavailable == true) FieldNote("Some saved access could not be read.", Modifier.padding(12.dp), error = true)
                        saved?.receivers?.forEachIndexed { index, receiver ->
                            if (index > 0) HorizontalDivider(color = MaterialTheme.colorScheme.outline)
                            Row(Modifier.fillMaxWidth().heightIn(min = 64.dp).clickable(role = androidx.compose.ui.semantics.Role.Button) { onSaved(receiver) }.padding(12.dp),
                                horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                                FieldIcon(if (receiver.mode == ConnectionMode.LAN) Glyph.Wifi else Glyph.Globe)
                                Column(Modifier.weight(1f)) {
                                    Text(receiver.name, style = MaterialTheme.typography.titleMedium)
                                    FieldLabel(receiver.routeLabel)
                                }
                                FieldIcon(Glyph.Chevron)
                            }
                        }
                    }
                    if (saved?.pendingInternet == true) FieldKey("Resume pending Internet invite") { onSaved(SavedReceiver(ConnectionMode.INTERNET, "")) }
                    FieldPanel {
                        PanelBar("Add a receiver")
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                FieldLabel("Invite key or link", Modifier.weight(1f))
                                FieldKey("Paste") {
                                    val clipboard = context.getSystemService(ClipboardManager::class.java)
                                    val item = clipboard?.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)
                                    onPaste(item?.text?.toString() ?: item?.uri?.toString().orEmpty())
                                }
                            }
                            OutlinedTextField(invite, onInvite, Modifier.fillMaxWidth(), label = { Text("Invite key or link") },
                                minLines = 2, maxLines = 4, isError = inputError.isNotBlank())
                            if (mode == null) FieldNote("Paste or scan to connect automatically.")
                            else if (mode != ConnectionMode.RECEIVER) FieldLabel("${mode.display} invite")
                            if (mode == ConnectionMode.LAN) OutlinedTextField(origin, onOrigin, Modifier.fillMaxWidth(),
                                label = { Text("Browser origin (optional)") }, singleLine = true,
                                supportingText = { Text("Enter the configured origin if the receiver uses a separately hosted browser app.") })
                            if (inputError.isNotBlank()) FieldNote(inputError, feedback, error = true)
                            FieldKey("Start listening", Modifier.fillMaxWidth(), enabled = invite.isNotBlank(), primary = true, onClick = onStart)
                        }
                    }
                }
            }
            if (!state.active) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outline)
                Surface(color = MaterialTheme.colorScheme.surface) {
                    Row(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        FieldNote("Have a QR invite?", Modifier.weight(1f))
                        Button(onScan, Modifier.heightIn(min = 54.dp), shape = RoundedCornerShape(14.dp),
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp)) {
                            Icon(painterResource(R.drawable.ic_scan_qr), null, Modifier.size(20.dp))
                            Spacer(Modifier.width(8.dp))
                            Text("Scan QR", style = MaterialTheme.typography.labelLarge)
                        }
                    }
                }
            }
        }
    }
}
