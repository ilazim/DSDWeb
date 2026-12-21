// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp

private val night = darkColorScheme(background = Color(0xFF0A0E12), surface = Color(0xFF0C1115),
    surfaceVariant = Color(0xFF172129), onSurfaceVariant = Color(0xFFAABAC3), onSurface = Color(0xFFC9D3DA),
    primary = Color(0xFF4EE6A6), onPrimary = Color(0xFF04241A), error = Color(0xFFFF8B80))
private val day = lightColorScheme(background = Color(0xFFE6E9E3), surface = Color(0xFFF6F7F3),
    surfaceVariant = Color(0xFFE1E8E0), onSurfaceVariant = Color(0xFF46545C), onSurface = Color(0xFF1B2228),
    primary = Color(0xFF1F6F54), onPrimary = Color(0xFFF6F7F3), error = Color(0xFFB3261E))

internal enum class AppTheme(val label: String) { SYSTEM("System"), DARK("Dark"), LIGHT("Light") }

@Composable
internal fun DsdWebTheme(theme: AppTheme, content: @Composable () -> Unit) {
    val dark = theme == AppTheme.DARK || (theme == AppTheme.SYSTEM && isSystemInDarkTheme())
    MaterialTheme(colorScheme = if (dark) night else day, content = content)
}

@Composable
internal fun ThemeAction(theme: AppTheme, onTheme: (AppTheme) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        TextButton(onClick = { open = true }) { Text("Theme") }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            for (option in AppTheme.entries) DropdownMenuItem(text = { Text(if (option == theme) "${option.label} (current)" else option.label) },
                onClick = { onTheme(option); open = false })
        }
    }
}

@Composable
internal fun ConnectionPage(state: ListeningState, saved: SavedAuthorizations?, invite: String, origin: String, theme: AppTheme, onTheme: (AppTheme) -> Unit,
    inputError: String, mode: ConnectionMode?, onInvite: (String) -> Unit, onOrigin: (String) -> Unit,
    onStart: () -> Unit, onScan: () -> Unit, onSaved: (ConnectionMode) -> Unit, onCancel: () -> Unit) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding()) {
                Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(18.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Image(painterResource(R.drawable.ic_eye_brand), contentDescription = null,
                            modifier = Modifier.size(48.dp).background(night.background, CircleShape).padding(6.dp))
                        Text("DSDWeb Remote", style = MaterialTheme.typography.headlineSmall,
                            modifier = Modifier.weight(1f).semantics { heading() })
                        ThemeAction(theme, onTheme)
                    }
                    Text("Listen to a receiver you’ve been invited to.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    if (state.active) {
                        LinearProgressIndicator(Modifier.fillMaxWidth())
                        Text(state.status, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                        if (state.receiver.isNotBlank()) Text(state.receiver)
                        OutlinedButton(onClick = onCancel) { Text("Cancel connection") }
                    } else {
                        if (state.status != INITIAL_CONNECTION_STATUS) Text(state.status, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                        Text("Saved authorisations", style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
                        if (saved == null) Text("Checking saved access…")
                        else {
                            if (saved.storageUnavailable) Text("Some saved access could not be read.", color = MaterialTheme.colorScheme.error)
                            if (saved.receivers.isEmpty()) Text("No authorised receivers saved yet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                            for (receiver in saved.receivers) Card(onClick = { onSaved(receiver.mode) }, modifier = Modifier.fillMaxWidth()) {
                                Column(Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(14.dp), verticalArrangement = Arrangement.Center) {
                                    Text(receiver.name, style = MaterialTheme.typography.titleSmall)
                                    Text(receiver.mode.display, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                            if (saved.pendingInternet) OutlinedButton(onClick = { onSaved(ConnectionMode.INTERNET) }) { Text("Resume pending Internet invite") }
                        }
                        HorizontalDivider()
                        Text("Add a receiver", style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
                        Text("Paste an invite key or link, or scan its QR code.")
                        OutlinedTextField(value = invite, onValueChange = onInvite, modifier = Modifier.fillMaxWidth(),
                            label = { Text("Internet or LAN invite or link") }, minLines = 2, maxLines = 4)
                        if (mode != null) Text("${mode.display} invite")
                        if (mode == ConnectionMode.LAN) OutlinedTextField(value = origin, onValueChange = onOrigin,
                            modifier = Modifier.fillMaxWidth(), label = { Text("Browser origin (optional)") }, singleLine = true,
                            supportingText = { Text("Enter the configured origin if the receiver uses a separately hosted browser app.") })
                        if (inputError.isNotBlank()) Text(inputError, Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                            color = MaterialTheme.colorScheme.error)
                        Button(enabled = invite.isNotBlank(), onClick = onStart) { Text("Start listening") }
                    }
                }
                if (!state.active) Row(Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 12.dp), horizontalArrangement = Arrangement.End) {
                    FloatingActionButton(onClick = onScan, shape = CircleShape, containerColor = MaterialTheme.colorScheme.primary,
                        contentColor = MaterialTheme.colorScheme.onPrimary) {
                        Icon(painterResource(R.drawable.ic_scan_qr), contentDescription = "Scan invite QR")
                    }
                }
            }
        }
}
