// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.roundToLong

internal fun canTune(state: ListeningState) = state.role?.allows("control.tune") == true && state.detail.health?.let {
    it.up && it.standard && it.input in setOf("rtl-sdr", "bridge")
} == true
internal fun canTrunk(state: ListeningState) = state.role?.allows("control.trunking") == true && state.detail.health?.let { it.up && it.standard } == true
internal const val MAX_RECEIVER_HZ = 6_000_000_000L
internal fun canManageSession(state: ListeningState) = state.role?.allows("control.session") == true && state.detail.health?.let {
    it.hasSessionControls && (it.up || it.armed || it.recovery == "retrying")
} == true
internal fun canConfigureDecoder(state: ListeningState) = canManageSession(state) && state.detail.lockIsMine && !state.actionBusy &&
    state.detail.health?.let { it.idle && it.armed && !it.up && !it.busy } == true
internal fun hasReceiverControls(state: ListeningState) = state.detail.controlTarget != null && (canTune(state) || canTrunk(state) || canManageSession(state) ||
    (state.role?.allows("control.session") == true && state.detail.receivers.size > 1))

private enum class ReceiverTab(val label: String, val glyph: Glyph) {
    LIVE("Live", Glyph.Live), LISTEN("Listen", Glyph.Listen), SIGNAL("Signal", Glyph.Signal), HISTORY("History", Glyph.History), CONTROLS("Controls", Glyph.Controls),
}

private fun ReceiverHealth?.phaseLabel() = when {
    this == null -> "Awaiting receiver status"
    recovery == "retrying" -> "Recovering RTL-SDR"
    recovery == "failed" -> "Receiver recovery failed"
    busy -> "Receiver busy"
    up -> "Receiver running"
    else -> "Receiver idle"
}

private fun ReceiverHealth?.phaseWarning() = this?.busy == true || this?.recovery == "failed"

private fun inputLabel(input: String?) = when (input) {
    "rtl-sdr" -> "RTL-SDR"
    "wav" -> "WAV replay"
    "iq" -> "I/Q replay"
    "bridge" -> "Bridge"
    "microphone" -> "Microphone"
    else -> null
}

@Composable
internal fun ReceiverPage(state: ListeningState, controls: ListeningService.ControlsBinder?, theme: AppTheme, onTheme: (AppTheme) -> Unit,
    onDisconnect: () -> Unit, onMute: () -> Unit) {
    val role = state.role ?: return
    val tabs = buildList {
        if (role.live && state.bandwidth != Bandwidth.AUDIO) add(ReceiverTab.LIVE)
        if (role.hasAudio || role.live) add(ReceiverTab.LISTEN)
        if (state.bandwidth == Bandwidth.FULL && role.allows("live.spectrum") && state.detail.plots.isNotEmpty()) add(ReceiverTab.SIGNAL)
        if (role.allows("history.events") && state.bandwidth != Bandwidth.AUDIO) add(ReceiverTab.HISTORY)
        if (hasReceiverControls(state)) add(ReceiverTab.CONTROLS)
    }
    var selection by rememberSaveable { mutableStateOf(tabs.firstOrNull()) }
    val current = selection.takeIf { it in tabs } ?: tabs.firstOrNull()
    LaunchedEffect(current) { selection = current }
    var confirmDisconnect by remember { mutableStateOf(false) }
    var shareInvite by remember { mutableStateOf(false) }
    val inviteRoutes = state.inviteRoutes
    LaunchedEffect(inviteRoutes) { if (inviteRoutes == null) shareInvite = false }
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding()) {
            FieldTopBar(theme, onTheme) { confirmDisconnect = true }
            Box(Modifier.weight(1f).fillMaxWidth()) {
                key(current, state.detail.controlTarget) {
                    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 18.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    when (current) {
                        ReceiverTab.LIVE -> LivePane(state)
                        ReceiverTab.LISTEN -> ListenPane(state, controls)
                        ReceiverTab.SIGNAL -> SignalPane(state.detail.plots)
                        ReceiverTab.HISTORY -> HistoryPane(state, controls)
                        ReceiverTab.CONTROLS -> ControlsPane(state, controls)
                        null -> Text("This role has no receiver activity to display.")
                    }
                    if (inviteRoutes != null && controls != null && current == tabs.firstOrNull()) {
                        FieldKey("Share receiver invite") { shareInvite = true }
                    }
                    if (current != ReceiverTab.CONTROLS && state.actionStatus.isNotBlank()) ActionFeedback(state)
                    }
                }
            }
            if (role.hasAudio || state.bandwidth == Bandwidth.TEXT) PlaybackStrip(state, onMute)
            if (tabs.isNotEmpty()) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outline)
                Surface {
                    Row(Modifier.fillMaxWidth().selectableGroup(), verticalAlignment = Alignment.Top) {
                        for (tab in tabs) {
                            val selected = current == tab
                            val colors = MaterialTheme.colorScheme
                            Column(Modifier.weight(1f).heightIn(min = 56.dp)
                                .background(if (selected) colors.primaryContainer else colors.surface)
                                .selectable(selected, role = androidx.compose.ui.semantics.Role.Tab) { selection = tab },
                                horizontalAlignment = Alignment.CenterHorizontally) {
                                HorizontalDivider(color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant,
                                    thickness = 2.dp)
                                Column(Modifier.padding(horizontal = 2.dp, vertical = 6.dp), horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    val content = if (selected) colors.primary else colors.onSurfaceVariant
                                    FieldIcon(tab.glyph, tint = content)
                                    Text(tab.label, style = MaterialTheme.typography.labelMedium.copy(letterSpacing = 0.sp), color = content,
                                        textAlign = androidx.compose.ui.text.style.TextAlign.Center)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if (shareInvite && inviteRoutes != null && controls != null) GuestInviteDialog(inviteRoutes, state.receiver, controls::issueInvite) { shareInvite = false }
    if (confirmDisconnect) AlertDialog(onDismissRequest = { confirmDisconnect = false },
        title = { Text("Disconnect receiver?") }, text = { Text("Playback stops. Saved access remains on this phone.") },
        confirmButton = { FieldKey("Disconnect") { confirmDisconnect = false; onDisconnect() } },
        dismissButton = { FieldKey("Keep listening") { confirmDisconnect = false } })
}

@Composable
private fun LivePane(state: ListeningState) {
    val data = state.detail
    val health = data.health
    val system = data.system
    FieldPanel {
        PanelBar("System") { FieldStatus(health.phaseLabel(), signal = health?.up == true, warning = health.phaseWarning(), live = true) }
        Text(system?.label ?: "No system identified", Modifier.padding(horizontal = 12.dp, vertical = 14.dp).semantics { heading() },
            style = MaterialTheme.typography.headlineMedium)
        if (system != null) {
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            ReadoutRow("Protocol", system.protocol, system.descriptor, system.id, Modifier.padding(horizontal = 12.dp, vertical = 8.dp))
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outline)
        Row(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant).padding(12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            FieldIcon(Glyph.Receiver)
            Column(Modifier.weight(1f)) {
                Text(listOfNotNull(health?.name ?: state.receiver.takeIf { it.isNotBlank() } ?: "Receiver", inputLabel(health?.input)).joinToString(" · "),
                    style = MaterialTheme.typography.titleMedium)
                val bandwidth = if (state.bandwidth == Bandwidth.FULL || state.bandwidth == Bandwidth.LOW) "${state.bandwidth.label} bandwidth" else state.bandwidth.label
                FieldNote("${state.role?.name} access · $bandwidth")
            }
        }
    }
    if (health?.throttled == true) FieldNote("The host tab is being throttled.")
    FieldRule("Current calls", "${data.liveCalls.size} active")
    if (data.liveCalls.isEmpty()) FieldPanel {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            val title = if (health?.up == true) "No current calls" else if (health?.busy == true) "Waiting for decoder" else "No activity"
            Text(title, style = MaterialTheme.typography.titleMedium)
            FieldNote(if (health?.up == true) "Authorized calls will appear here." else "Calls will appear when the receiver starts decoding.")
        }
    } else FieldPanel {
        data.liveCalls.forEachIndexed { index, call ->
            if (index > 0) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            val audible = state.playing && call.callId != null && call.callId in state.audibleCallIds
            val colors = MaterialTheme.colorScheme
            Row(Modifier.height(IntrinsicSize.Min).fillMaxWidth().background(if (audible) colors.primaryContainer else colors.surface)) {
                Spacer(Modifier.width(3.dp).fillMaxHeight().background(if (audible) colors.primary else colors.outline))
                Column(Modifier.weight(1f).padding(horizontal = 10.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(call.group, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                        FieldStatus(if (audible) "Audible" else "Active", signal = audible)
                    }
                    ReadoutRow(if (call.privateCall) "Destination" else "Talkgroup", call.id.toString(), "Radio", call.radio)
                }
            }
        }
    }
}

@Composable
private fun ReadoutRow(label: String, value: String, otherLabel: String?, otherValue: String?, modifier: Modifier = Modifier) {
    Row(modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Column(Modifier.weight(1f)) {
            FieldLabel(label)
            Text(value, style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace))
        }
        if (otherLabel != null && otherValue != null) Column(Modifier.weight(1f)) {
            FieldLabel(otherLabel)
            Text(otherValue, style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace))
        }
    }
}

@Composable
private fun PlaybackStrip(state: ListeningState, onMute: () -> Unit) {
    val textOnly = state.bandwidth == Bandwidth.TEXT
    val label = when {
        textOnly -> "Text only"
        state.muted -> "Audio muted"
        state.playing -> "Playback on"
        else -> "Audio standing by"
    }
    HorizontalDivider(color = MaterialTheme.colorScheme.outline)
    Surface(color = MaterialTheme.colorScheme.surfaceVariant) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically) {
            FieldIcon(Glyph.Listen)
            Column(Modifier.weight(1f)) {
                FieldStatus(label, signal = state.playing && !textOnly)
                FieldNote(when {
                    textOnly -> "Audio is off in this mode."
                    state.playing && state.talkgroups.isNotEmpty() && state.bandwidth != Bandwidth.AUDIO -> state.talkgroups.joinToString(" · ")
                    state.playing -> "Authorized audio"
                    state.muted -> "Playback paused"
                    else -> state.status
                })
            }
            if (!textOnly && state.role?.hasAudio == true) FieldKey(if (state.muted) "Unmute" else "Mute", onClick = onMute)
        }
    }
}

@Composable
private fun ActionFeedback(state: ListeningState) {
    if (state.actionBusy || state.actionStatus.isNotBlank()) FieldPanel {
        FieldNote(if (state.actionBusy) "Waiting for the receiver…" else state.actionStatus,
            Modifier.padding(12.dp).semantics { liveRegion = LiveRegionMode.Polite }, error = state.actionError)
    }
}

@Composable
private fun ListenPane(state: ListeningState, controls: ListeningService.ControlsBinder?) {
    val role = state.role ?: return
    FieldHeading("Listen", "Playback and receive settings for this phone.")
    FieldRule("Bandwidth")
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (mode in Bandwidth.entries.filter { it != Bandwidth.AUDIO || role.hasAudio }.filter { it != Bandwidth.TEXT || role.live }) {
            FieldOption(mode.label, mode == state.bandwidth) { controls?.bandwidth(mode) }
        }
    }
    if (!role.hasAudio || state.bandwidth == Bandwidth.TEXT) {
        FieldNote(if (role.hasAudio) "Text only shows authorized activity without playing audio." else "This role can view activity but has no audio access.")
        return
    }
    FieldPanel {
        PanelBar("Volume") { FieldLabel("${(state.volume * 100).toInt()}%") }
        Slider(value = state.volume, onValueChange = { controls?.volume(it) }, modifier = Modifier.padding(horizontal = 12.dp)
            .semantics { contentDescription = "Volume" })
    }
    FieldRule("Receive talkgroups")
    var only by remember(state.choice) { mutableStateOf(state.choice.ids != null) }
    var ids by remember(state.choice) { mutableStateOf(state.choice.ids.orEmpty().joinToString(", ")) }
    var mix by remember(state.choice) { mutableStateOf(state.choice.mix) }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        FieldOption("All allowed", !only, Modifier.weight(1f)) { only = false }
        FieldOption("Only these", only, Modifier.weight(1f)) { only = true }
    }
    val selected = ids.split(',').map(String::trim).filter(String::isNotEmpty)
    val valid = selected.size <= 256 && selected.all { it.toIntOrNull()?.let { id -> id in 0..0xffffff } == true }
    if (only) {
        OutlinedTextField(ids, { ids = it.take(2304) }, label = { Text("Talkgroup IDs, separated by commas") }, modifier = Modifier.fillMaxWidth(),
            isError = !valid, supportingText = { Text("Leave empty to receive no talkgroups.") })
        val names = state.detail.names.entries.take(30)
        if (names.isNotEmpty()) Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for ((id, name) in names) FieldOption(name, id.toString() in selected) {
                ids = if (id.toString() in selected) selected.filterNot { it == id.toString() }.joinToString(", ")
                else (selected + id.toString()).joinToString(", ")
            }
        }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        FieldOption("Priority audio", !mix, Modifier.weight(1f)) { mix = false }
        FieldOption("Mix calls", mix, Modifier.weight(1f)) { mix = true }
    }
    FieldKey("Apply receive settings", enabled = !state.actionBusy && (!only || valid), primary = true, onClick = {
        controls?.receive(ReceiveChoice(if (only) selected.map(String::toInt).toSet() else null, mix))
    })
    val effective = state.detail.effective.ids
    Text(if (effective == null) "Receiver: all allowed talkgroups" else "Receiver: ${effective.sorted().joinToString().ifBlank { "no talkgroups" }}")
}

@Composable
private fun FieldOption(value: String, selected: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    OutlinedButton(onClick, modifier.heightIn(min = 48.dp).semantics { this.selected = selected }, shape = panelShape,
        colors = ButtonDefaults.outlinedButtonColors(containerColor = if (selected) colors.primaryContainer else colors.surface,
            contentColor = if (selected) colors.primary else colors.onSurface),
        border = BorderStroke(1.dp, if (selected) colors.primary else colors.outline), contentPadding = PaddingValues(8.dp)) {
        Text(value, style = MaterialTheme.typography.labelLarge)
    }
}

@Composable
private fun SignalPane(plots: Map<String, Plot>) {
    val color = MaterialTheme.colorScheme.primary
    FieldHeading("Signal", "Live plots reported by the selected receiver.")
    for ((name, plot) in plots.toSortedMap()) {
        FieldPanel {
            PanelBar(name)
            Canvas(Modifier.fillMaxWidth().height(140.dp).padding(8.dp).semantics { contentDescription = "$name plot" }) {
                when (name) {
                    "constellation" -> plot.points.chunked(2).filter { it.size == 2 }.forEach { point ->
                        drawCircle(color, 2.dp.toPx(), Offset((point[0] + 1) * size.width / 2, (1 - point[1]) * size.height / 2))
                    }
                    "eye" -> {
                        val span = plot.samplesPerSymbol * 2
                        if (span > 1) plot.points.chunked(span).filter { it.size == span }.forEach { segment ->
                            val line = Path()
                            segment.forEachIndexed { index, y ->
                                val x = size.width * index / (span - 1)
                                val point = size.height * (1 - y) / 2
                                if (index == 0) line.moveTo(x, point) else line.lineTo(x, point)
                            }
                            drawPath(line, color.copy(alpha = .28f), style = Stroke(1.dp.toPx()))
                        }
                    }
                    else -> {
                        val line = Path()
                        plot.points.forEachIndexed { i, y ->
                            val x = size.width * i / (plot.points.size - 1)
                            val point = size.height * (1 - y)
                            if (i == 0) line.moveTo(x, point) else line.lineTo(x, point)
                        }
                        drawPath(line, color, style = Stroke(2.dp.toPx()))
                    }
                }
            }
        }
    }
}

@Composable
private fun HistoryPane(state: ListeningState, controls: ListeningService.ControlsBinder?) {
    FieldHeading("History", "Authorized events for the selected receiver.")
    FieldKey("Load recent events", enabled = !state.actionBusy) { controls?.history(false) }
    if (state.detail.historyLoaded) FieldPanel {
        PanelBar("Events")
        if (state.detail.history.isEmpty()) FieldNote("No events available.", Modifier.padding(12.dp))
        state.detail.history.forEachIndexed { index, event ->
            if (index > 0) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Text(event, Modifier.padding(12.dp), style = MaterialTheme.typography.bodyMedium)
        }
    }
    if (state.detail.before != null) FieldKey("Load older events", enabled = !state.actionBusy) { controls?.history(true) }
}

@Composable
private fun ControlsPane(state: ListeningState, controls: ListeningService.ControlsBinder?) {
    val detail = state.detail
    val health = detail.health
    val target = detail.controlTarget
    val canManage = state.role?.allows("control.session") == true
    var frequency by remember { mutableStateOf("") }
    var hold by remember { mutableStateOf("") }
    val locked = detail.lockHolder != null && !detail.lockIsMine
    val actionsEnabled = controls != null && !state.actionBusy && !locked && health?.busy != true
    FieldHeading("Controls", listOfNotNull(health?.name ?: state.receiver.takeIf { it.isNotBlank() }, state.role?.name?.let { "$it access" }).joinToString(" · "))
    ActionFeedback(state)
    FieldPanel {
        PanelBar("Receiver") { FieldStatus(health.phaseLabel(), signal = health?.up == true, warning = health.phaseWarning(), live = true) }
        if (canManage && detail.receivers.size > 1) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                FieldLabel("Selected receiver")
                FieldDropdown(health?.name ?: detail.receivers.find { it.id == target?.id }?.name ?: "Select receiver",
                    detail.receivers, { it.name }, controls != null && !state.actionBusy) { controls?.receiver(it.id) }
            }
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        }
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                FieldIcon(Glyph.Lock)
                Column(Modifier.weight(1f)) {
                    FieldLabel("Control lock")
                    Text(detail.lockHolder?.let { if (detail.lockIsMine) "You hold the controls" else "Locked by $it" } ?: "Controls unlocked",
                        style = MaterialTheme.typography.titleMedium)
                }
                val lockAction = if (detail.lockIsMine) "release" else "request"
                FieldKey(if (detail.lockIsMine) "Release" else "Request", enabled = controls != null && !state.actionBusy) { controls?.lock(lockAction) }
            }
            if (locked && state.role?.allows("members.manage") == true) {
                FieldKey("Take over", enabled = controls != null && !state.actionBusy) { controls?.lock("takeover") }
            }
        }
    }
    if (canManage && health != null && target != null && (health.decoderMode != null || health.simultaneous != null)) {
        DecoderSetup(state, target, health, controls)
    }
    if (canTune(state) || canTrunk(state)) FieldPanel {
        PanelBar("While running")
        if (canTune(state)) {
            val hertz = frequency.toDoubleOrNull()?.takeIf { it.isFinite() && it > 0 && it <= MAX_RECEIVER_HZ / 1_000_000.0 }
                ?.times(1_000_000)?.roundToLong()?.takeIf { it > 0 }
            Row(Modifier.padding(12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(frequency, { frequency = it.take(14) }, Modifier.weight(1f), label = { Text("Frequency (MHz)") },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), singleLine = true, enabled = actionsEnabled)
                FieldKey("Tune", enabled = actionsEnabled && hertz != null) { controls?.control("rtl_set_freq", hertz) }
            }
        }
        if (canTrunk(state)) {
            if (canTune(state)) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                val follows = detail.trunkFollowing
                if (follows == null) {
                    FieldLabel("Trunk following")
                    FieldDropdown("Set trunk following", listOf(true, false), { if (it) "Enable" else "Disable" }, actionsEnabled) {
                        controls?.control("trunk_set", if (it) 1 else 0)
                    }
                } else Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("Trunk following", style = MaterialTheme.typography.titleMedium)
                        FieldStatus(if (follows) "On" else "Off", signal = follows)
                    }
                    Switch(follows, { controls?.control("trunk_set", if (it) 1 else 0) }, Modifier.heightIn(min = 48.dp)
                        .semantics { contentDescription = "Trunk following" }, enabled = actionsEnabled)
                }
                val talkgroup = hold.toLongOrNull()?.takeIf { it in 1..0xffffff }
                OutlinedTextField(hold, { hold = it.take(8) }, Modifier.fillMaxWidth(), label = { Text("Hold talkgroup") },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), singleLine = true, enabled = actionsEnabled)
                detail.heldTalkgroup?.let { FieldNote("Hold requested for talkgroup $it") }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FieldKey("Hold", Modifier.weight(1f), enabled = actionsEnabled && talkgroup != null) { controls?.control("tg_hold_set", talkgroup) }
                    FieldKey("Release hold", Modifier.weight(1f), enabled = actionsEnabled) { controls?.control("tg_hold_set", 0) }
                }
            }
        }
    } else if (health?.standard == false) {
        FieldNote("Tune, trunk following and talkgroup hold are unavailable during simultaneous decoding.")
    }
    if (canManageSession(state) && health != null) {
        FieldRule("Decoder session")
        when {
            health.recovery == "retrying" -> FieldKey("Stop decoder", Modifier.fillMaxWidth(), enabled = controls != null && !state.actionBusy && !locked) { controls?.control("quit") }
            health.busy -> FieldKey("Receiver busy", Modifier.fillMaxWidth(), enabled = false) { }
            health.up -> FieldKey("Stop decoder", Modifier.fillMaxWidth(), enabled = actionsEnabled) { controls?.control("quit") }
            health.armed -> FieldKey("Start decoder", Modifier.fillMaxWidth(), enabled = actionsEnabled) { controls?.control("session.start") }
        }
        if (!health.up && !health.busy) FieldNote("Tune and trunk following require standard decoding.")
    }
}

@Composable
private fun DecoderSetup(state: ListeningState, target: ReceiverTarget, health: ReceiverHealth, controls: ListeningService.ControlsBinder?) {
    val mode = health.decoderMode
    var selected by remember(target, mode, health.modes) { mutableStateOf(mode) }
    val enabled = controls != null && canConfigureDecoder(state)
    val reason = when {
        !health.armed -> "Remote start and mode changes are off on the host."
        state.actionBusy -> "Waiting for the host to confirm the change…"
        health.busy || health.up -> "Available to edit when the receiver is idle."
        !state.detail.lockIsMine -> "Request the control lock to edit."
        else -> "Saved on the host for the next start."
    }
    FieldPanel {
        PanelBar("Decoder setup") { FieldLabel("Host settings") }
        health.simultaneous?.let { simultaneous ->
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("Simultaneous trunking", style = MaterialTheme.typography.titleMedium)
                        val status = when {
                            simultaneous.active -> "On · Active"
                            health.up -> if (simultaneous.enabled) "On · Next start" else "Off · Decoder running"
                            simultaneous.enabled -> "On · Next start"
                            else -> "Off · Next start"
                        }
                        FieldStatus(status, signal = simultaneous.active || simultaneous.enabled)
                    }
                    Switch(simultaneous.enabled, { controls?.simultaneous(target, it) }, Modifier.heightIn(min = 48.dp)
                        .semantics { contentDescription = "Simultaneous trunking" }, enabled = enabled)
                }
                FieldNote("Decode multiple channels in one capture at the next start.")
            }
        }
        if (mode != null) {
            if (health.simultaneous != null) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                val pendingMode = selected != mode
                FieldLabel(if (pendingMode) "Mode · Current: ${decoderModes[mode] ?: mode}" else "Mode")
                if (health.modes.isEmpty()) Text(decoderModes[mode] ?: mode, style = MaterialTheme.typography.titleMedium)
                else {
                    val choose: @Composable (Modifier) -> Unit = { modifier ->
                        FieldDropdown(selected?.let { decoderModes[it] ?: it } ?: "Select mode", health.modes,
                            { decoderModes[it] ?: it }, enabled, modifier) { selected = it }
                    }
                    val apply: @Composable () -> Unit = {
                        FieldKey("Apply mode", enabled = enabled && pendingMode) { selected?.let { controls?.mode(target, it) } }
                    }
                    if (LocalDensity.current.fontScale >= 1.25f) {
                        choose(Modifier.fillMaxWidth())
                        if (pendingMode) apply()
                    } else Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        choose(Modifier.weight(1f))
                        if (pendingMode) apply()
                    }
                }
            }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        FieldNote(if (health.armed && !health.up && !health.busy && health.modes.isEmpty() && health.simultaneous == null)
            "This host does not offer idle-only mode changes." else reason,
            Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant).padding(12.dp))
    }
}

@Composable
private fun <T> FieldDropdown(label: String, choices: List<T>, option: (T) -> String, enabled: Boolean,
    modifier: Modifier = Modifier.fillMaxWidth(), onSelect: (T) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box(modifier) {
        OutlinedButton({ open = true }, Modifier.fillMaxWidth().heightIn(min = 48.dp), enabled, shape = panelShape) {
            Text(label, Modifier.weight(1f))
            FieldIcon(Glyph.Down)
        }
        DropdownMenu(open && enabled, { open = false }) {
            choices.forEach { item -> DropdownMenuItem({ Text(option(item)) }, { open = false; onSelect(item) }) }
        }
    }
}
