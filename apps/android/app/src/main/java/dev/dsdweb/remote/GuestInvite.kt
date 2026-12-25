// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.os.PersistableBundle
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal data class InviteRoutes(val lan: Boolean, val internet: Boolean)
internal fun readInviteRoutes(result: JsonObject): InviteRoutes? {
    if (result.keys != setOf("lan", "internet") || result.values.any { it != JsonPrimitive(true) && it != JsonPrimitive(false) }) return null
    return InviteRoutes(result.flag("lan"), result.flag("internet")).takeIf { it.lan || it.internet }
}

internal enum class GuestRole(val id: String, val label: String) {
    LISTENER("listener", "Listener"), MONITOR("monitor", "Monitor"), OPERATOR("operator", "Operator"), FEED("feed", "Feed"),
}
internal class GuestInviteOptions(private val role: GuestRole, private val label: String, private val hours: Int, private val uses: Int) {
    fun fields() = buildJsonObject { put("role", role.id); put("label", label); put("hours", hours); put("uses", uses) }
}
internal class IssuedGuestInvite(val key: String, val link: String)

internal fun readIssuedInvite(result: JsonObject?, hostKey: String): IssuedGuestInvite {
    val failure = RemoteFailure(Failure.PROTOCOL, "The receiver returned an invalid invite.")
    val key = result?.label("key", 2048) ?: throw failure
    val link = result.label("link", MAX_INVITE_INPUT) ?: throw failure
    val url = link.toHttpUrlOrNull()?.takeIf { it.isHttps && it.username.isEmpty() && it.password.isEmpty() } ?: throw failure
    val invite = try { parseReceiverInvite(key) } catch (_: RemoteFailure) { throw failure }
    if (url.fragment != "join=$key" || invite.host != hostKey) throw failure
    return IssuedGuestInvite(key, link)
}

@Composable
internal fun GuestInviteDialog(routes: InviteRoutes, receiver: String, issue: suspend (GuestInviteOptions) -> IssuedGuestInvite, close: () -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var role by remember { mutableStateOf(GuestRole.LISTENER) }
    var name by remember { mutableStateOf(receiver.ifBlank { "Receiver" }.take(64)) }
    var hours by remember { mutableStateOf("24") }
    var uses by remember { mutableStateOf("1") }
    var busy by remember { mutableStateOf(false) }
    var status by remember { mutableStateOf("") }
    var issued by remember { mutableStateOf<IssuedGuestInvite?>(null) }
    val duration = hours.toIntOrNull()?.takeIf { it in 1..720 }
    val count = uses.toIntOrNull()?.takeIf { it in 1..100 }
    AlertDialog(onDismissRequest = { if (!busy) close() }, title = { Text("Share receiver invite") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val invite = issued
            if (invite == null) {
                FieldNote(if (routes.lan && routes.internet) "Local network and Internet" else if (routes.lan) "Local network" else "Internet")
                for (option in GuestRole.entries) FilterChip(option == role, { role = option }, label = { Text(option.label) }, enabled = !busy)
                OutlinedTextField(name, { name = it.take(64).filterNot(Char::isISOControl) }, label = { Text("Receiver label") }, singleLine = true, enabled = !busy)
                OutlinedTextField(hours, { hours = it.take(3) }, label = { Text("Expires in hours (1–720)") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), enabled = !busy)
                OutlinedTextField(uses, { uses = it.take(3) }, label = { Text("Allowed uses (1–100)") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), enabled = !busy)
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            } else {
                FieldNote("The receiver created a ${role.label.lowercase()} invite. Share it with the intended recipient.")
                FieldKey("Copy invite key") {
                    val clip = ClipData.newPlainText("Receiver invite", invite.key)
                    clip.description.extras = PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
                    context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(clip)
                    status = "Invite copied."
                }
                FieldKey("Share invite link") {
                    context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain")
                        .putExtra(Intent.EXTRA_TEXT, invite.link), "Share receiver invite"))
                }
            }
            if (status.isNotBlank()) FieldNote(status, error = issued == null)
        }
    }, confirmButton = {
        if (issued == null) TextButton(enabled = !busy && name.isNotBlank() && duration != null && count != null, onClick = {
            if (duration == null || count == null) return@TextButton
            busy = true
            status = ""
            scope.launch {
                try { issued = issue(GuestInviteOptions(role, name.trim(), duration, count)) }
                catch (error: RemoteFailure) { status = error.message.orEmpty() }
                finally { busy = false }
            }
        }) { Text("Create invite") }
    }, dismissButton = { TextButton(enabled = !busy, onClick = close) { Text("Close") } })
}
