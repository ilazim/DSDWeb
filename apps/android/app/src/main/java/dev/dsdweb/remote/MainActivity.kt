// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import android.Manifest
import android.content.Intent
import android.content.ComponentName
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.IBinder
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.luminance
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.core.content.ContextCompat
import androidx.core.content.edit
import androidx.core.view.WindowCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    private var controls by mutableStateOf<ListeningService.ControlsBinder?>(null)
    private var incoming by mutableStateOf<String?>(null)
    private var bound = false
    private val service = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) { controls = binder as ListeningService.ControlsBinder }
        override fun onServiceDisconnected(name: ComponentName) { controls = null }
    }

    override fun onStart() {
        super.onStart()
        bound = bindService(Intent(this, ListeningService::class.java), service, BIND_AUTO_CREATE)
    }

    override fun onStop() {
        if (bound) unbindService(service)
        bound = false
        controls = null
        super.onStop()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) receiveInvite(intent)
        val settings = getSharedPreferences("appearance", MODE_PRIVATE)
        setContent {
            val state by ListeningService.state.collectAsStateWithLifecycle()
            var theme by remember { mutableStateOf(AppTheme.entries.find { it.name == settings.getString("theme", null) } ?: AppTheme.DARK) }
            val changeTheme: (AppTheme) -> Unit = { next -> theme = next; settings.edit { putString("theme", next.name) } }
            val lifecycle = LocalLifecycleOwner.current.lifecycle
            var saved by remember { mutableStateOf<SavedAuthorizations?>(null) }
            LaunchedEffect(lifecycle, state.active) {
                if (!state.active) lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                    while (true) {
                        val current = withContext(Dispatchers.IO) {
                            runCatching { AccessStore(applicationContext).authorizations() }
                                .getOrElse { SavedAuthorizations(storageUnavailable = true) }
                        }
                        saved = current
                        val expiry = current.receivers.mapNotNull { it.expires }.minOrNull() ?: break
                        delay((expiry - System.currentTimeMillis()).coerceAtLeast(1))
                    }
                }
            }
            // Keep the invite in memory until the user starts listening. Do not put it in saved instance state.
            var invite by remember { mutableStateOf("") }
            var origin by remember { mutableStateOf("") }
            var inputError by remember { mutableStateOf("") }
            var scanning by remember { mutableStateOf(false) }
            val connectInput: (String, String) -> Unit = { input, browserOrigin ->
                scanning = false
                inputError = ""
                when {
                    ListeningService.state.value.active -> inputError = "Disconnect from the current receiver before opening another invite."
                    input.isBlank() -> inputError = "There is no invite text to paste."
                    input.length > MAX_INVITE_INPUT -> inputError = "This invite is too long."
                    startListening(input, browserOrigin) -> invite = ""
                    else -> inputError = START_ERROR
                }
            }
            LaunchedEffect(lifecycle, incoming) {
                lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                    val input = incoming ?: return@repeatOnLifecycle
                    incoming = null
                    connectInput(input, "")
                }
            }
            val cameraPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
                if (allowed) scanning = true else inputError = "Camera permission is unavailable. You can still paste the invite."
            }
            val mode = remember(invite) { runCatching { inviteMode(invite) }.getOrNull() }
            DsdWebTheme(theme) {
                val lightBars = MaterialTheme.colorScheme.background.luminance() > .5f
                SideEffect {
                    val bars = WindowCompat.getInsetsController(window, window.decorView)
                    bars.isAppearanceLightStatusBars = lightBars
                    bars.isAppearanceLightNavigationBars = lightBars
                }
                if (scanning && !state.active) InviteCamera(
                    onClose = { scanning = false },
                    onResult = { if (scanning) connectInput(it, "") }, onUnavailable = {
                        scanning = false
                        inputError = "No usable camera was found. You can still paste the invite."
                    },
                )
                if (!state.settled) ConnectionPage(state, saved, invite, origin, theme, changeTheme, inputError, mode,
                    onInvite = {
                        if (completeReceiverInvite(it)) connectInput(it, "")
                        else { invite = it.take(MAX_INVITE_INPUT); inputError = "" }
                    },
                    onPaste = { connectInput(it, origin) },
                    onOrigin = { origin = it.take(251); inputError = "" },
                    onStart = { connectInput(invite, origin) },
                    onScan = {
                        inputError = ""
                        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
                            inputError = "No usable camera was found. You can still paste the invite."
                        } else if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                            scanning = true
                        } else cameraPermission.launch(Manifest.permission.CAMERA)
                    }, onSaved = { if (!startListening("", "", it.mode, it.scope)) inputError = START_ERROR },
                    onCancel = { startService(command(ListeningService.DISCONNECT)) },
                ) else ReceiverPage(state, controls, theme, changeTheme,
                    onDisconnect = { startService(command(ListeningService.DISCONNECT)) },
                    onMute = { startService(command(ListeningService.MUTE)) })
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receiveInvite(intent)
    }

    private fun receiveInvite(intent: Intent) {
        val input = when (intent.action) {
            Intent.ACTION_VIEW -> intent.data?.takeIf { it.scheme == "dsdweb" && it.host == "join" }?.toString()
            Intent.ACTION_SEND -> intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
            else -> null
        } ?: return
        // Consume the link once. Never retain it in the activity's restored intent.
        setIntent(Intent(this, MainActivity::class.java))
        incoming = input.take(MAX_INVITE_INPUT + 1)
    }

    private fun startListening(invite: String, origin: String, mode: ConnectionMode? = null, scope: String? = null): Boolean = try {
        startForegroundService(command(ListeningService.CONNECT)
            .putExtra(ListeningService.INVITE, invite).putExtra(ListeningService.ORIGIN, origin)
            .putExtra(ListeningService.INTERNET, mode == ConnectionMode.INTERNET)
            .putExtra(ListeningService.RECEIVER_SCOPE, scope))
        true
    } catch (_: IllegalStateException) { false }
    catch (_: SecurityException) { false }

    private fun command(action: String) = Intent(this, ListeningService::class.java).setAction(action)
}

private const val START_ERROR = "Android did not start playback. Keep this app open and try again."
