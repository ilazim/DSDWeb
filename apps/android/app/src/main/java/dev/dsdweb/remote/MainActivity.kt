// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.core.content.ContextCompat

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            val state by ListeningService.state.collectAsStateWithLifecycle()
            // Keep the invite in memory until the user starts listening. Do not put it in saved instance state.
            var invite by remember { mutableStateOf("") }
            var origin by remember { mutableStateOf("") }
            var inputError by remember { mutableStateOf("") }
            var scanning by remember { mutableStateOf(false) }
            val cameraPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
                if (allowed) scanning = true else inputError = "Camera permission is unavailable. You can still paste the invite."
            }
            val mode = remember(invite) { runCatching { inviteMode(invite) }.getOrNull() }
            MaterialTheme {
                if (scanning && !state.active) InviteCamera(
                    onClose = { scanning = false },
                    onResult = { result ->
                        if (scanning) {
                            scanning = false
                            try {
                                if (result.length > 4096) throw RemoteFailure(Failure.INVITE, "That QR code is not a DSDWeb invite.")
                                when (inviteMode(result)) {
                                    ConnectionMode.INTERNET -> parseInternetInvite(result)
                                    ConnectionMode.LAN -> parseInvite(result, "")
                                }
                                invite = result
                                inputError = ""
                            } catch (error: RemoteFailure) { inputError = error.message.orEmpty() }
                        }
                    }, onUnavailable = {
                        scanning = false
                        inputError = "No usable camera was found. You can still paste the invite."
                    },
                )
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
                                modifier = Modifier.fillMaxWidth(), label = { Text("Internet or LAN invite or link") }, minLines = 2, maxLines = 4)
                            OutlinedButton(onClick = {
                                inputError = ""
                                if (!packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
                                    inputError = "No usable camera was found. You can still paste the invite."
                                } else if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                                    scanning = true
                                } else cameraPermission.launch(Manifest.permission.CAMERA)
                            }) { Text("Scan invite QR") }
                            if (mode != null) Text("${mode.display} invite")
                            if (mode == ConnectionMode.LAN) OutlinedTextField(value = origin, onValueChange = { origin = it.take(251); inputError = "" },
                                modifier = Modifier.fillMaxWidth(), label = { Text("Browser origin (optional)") }, singleLine = true,
                                supportingText = { Text("Use the exact bridge-configured origin if the browser app runs at another address.") })
                            if (inputError.isNotEmpty()) Text(inputError, color = MaterialTheme.colorScheme.error)
                            Button(enabled = invite.isNotBlank(), onClick = {
                                if (startListening(invite, origin)) invite = ""
                                else inputError = "Android did not start playback. Keep this app open and try again."
                            }) { Text("Start listening") }
                            OutlinedButton(onClick = {
                                if (!startListening("", "", ConnectionMode.INTERNET)) inputError = "Android did not start playback. Keep this app open and try again."
                            }) { Text("Reconnect to saved Internet receiver") }
                            OutlinedButton(onClick = {
                                if (!startListening("", "", ConnectionMode.LAN)) inputError = "Android did not start playback. Keep this app open and try again."
                            }) { Text("Reconnect to saved LAN receiver") }
                        }
                    }
                }
            }
        }
    }

    private fun startListening(invite: String, origin: String, mode: ConnectionMode? = null): Boolean = try {
        startForegroundService(command(ListeningService.CONNECT)
            .putExtra(ListeningService.INVITE, invite).putExtra(ListeningService.ORIGIN, origin)
            .putExtra(ListeningService.INTERNET, mode == ConnectionMode.INTERNET))
        true
    } catch (_: IllegalStateException) { false }
    catch (_: SecurityException) { false }

    private fun command(action: String) = Intent(this, ListeningService::class.java).setAction(action)
}
