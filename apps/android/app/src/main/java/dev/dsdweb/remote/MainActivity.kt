// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            val state by ListeningService.state.collectAsStateWithLifecycle()
            // Keep the invite in memory until the user starts listening. Do not put it in saved instance state.
            var invite by remember { mutableStateOf("") }
            var origin by remember { mutableStateOf("") }
            var inputError by remember { mutableStateOf("") }
            MaterialTheme {
                Surface(Modifier.fillMaxSize()) {
                    Column(
                        modifier = Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(24.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        Text("DSDWeb Remote", style = MaterialTheme.typography.headlineMedium)
                        Text(state.status, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                        if (state.active) {
                            if (state.receiver.isNotBlank()) Text(state.receiver, style = MaterialTheme.typography.titleLarge)
                            state.role?.let { Text("Role: ${it.name}") }
                            if (state.talkgroups.isNotEmpty()) Text("Audible: ${state.talkgroups.joinToString()}")
                            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                Button(onClick = { startService(command(ListeningService.DISCONNECT)) }) { Text("Disconnect") }
                                if (state.role?.hasAudio == true) {
                                    OutlinedButton(onClick = { startService(command(ListeningService.MUTE)) }) {
                                        Text(if (state.muted) "Unmute" else "Mute")
                                    }
                                }
                            }
                        } else {
                            OutlinedTextField(value = invite, onValueChange = { invite = it.take(4096); inputError = "" },
                                modifier = Modifier.fillMaxWidth(), label = { Text("LAN invite or link") }, minLines = 2, maxLines = 4)
                            OutlinedTextField(value = origin, onValueChange = { origin = it.take(251); inputError = "" },
                                modifier = Modifier.fillMaxWidth(), label = { Text("Browser origin (optional)") }, singleLine = true,
                                supportingText = { Text("Use the exact bridge-configured origin if the browser app runs at another address.") })
                            if (inputError.isNotEmpty()) Text(inputError, color = MaterialTheme.colorScheme.error)
                            Button(enabled = invite.isNotBlank(), onClick = {
                                if (startListening(invite, origin)) invite = ""
                                else inputError = "Android did not start playback. Keep this app open and try again."
                            }) { Text("Start listening") }
                            OutlinedButton(onClick = {
                                if (!startListening("", "")) inputError = "Android did not start playback. Keep this app open and try again."
                            }) { Text("Reconnect to saved receiver") }
                        }
                    }
                }
            }
        }
    }

    private fun startListening(invite: String, origin: String): Boolean = try {
        startForegroundService(command(ListeningService.CONNECT)
            .putExtra(ListeningService.INVITE, invite).putExtra(ListeningService.ORIGIN, origin))
        true
    } catch (_: IllegalStateException) { false }
    catch (_: SecurityException) { false }

    private fun command(action: String) = Intent(this, ListeningService::class.java).setAction(action)
}
