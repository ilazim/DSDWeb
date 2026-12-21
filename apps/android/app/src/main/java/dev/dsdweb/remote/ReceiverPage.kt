// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlin.math.roundToLong

internal fun canTune(state: ListeningState) = state.role?.allows("control.tune") == true && state.detail.health?.let {
    it.up && it.input in setOf("rtl-sdr", "bridge")
} == true
internal fun canTrunk(state: ListeningState) = state.role?.allows("control.trunking") == true && state.detail.health?.up == true
internal const val MAX_RECEIVER_HZ = 6_000_000_000L
internal fun canManageSession(state: ListeningState) = state.role?.allows("control.session") == true && state.detail.health?.let {
    it.hasSessionControls && (it.up || it.armed)
} == true
internal fun hasReceiverControls(state: ListeningState) = state.detail.controlTarget != null && (canTune(state) || canTrunk(state) || canManageSession(state) ||
    (state.role?.allows("control.session") == true && state.detail.receivers.size > 1))

private enum class ReceiverTab(val label: String) { LIVE("Live"), LISTEN("Listen"), SIGNAL("Signal"), HISTORY("History"), CONTROLS("Controls") }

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
    var selection by remember { mutableStateOf(tabs.firstOrNull()) }
    val current = selection.takeIf { it in tabs } ?: tabs.firstOrNull()
    LaunchedEffect(current) { selection = current }
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding().padding(horizontal = 18.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(state.detail.health?.name ?: state.receiver.ifBlank { "Receiver" }, style = MaterialTheme.typography.titleLarge,
                    modifier = Modifier.weight(1f).padding(top = 12.dp))
                ThemeAction(theme, onTheme)
            }
            Text(state.status, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for (tab in tabs) FilterChip(selected = current == tab, onClick = { selection = tab }, label = { Text(tab.label) })
            }
            key(current, state.detail.controlTarget) {
                Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    when (current) {
                        ReceiverTab.LIVE -> LivePane(state)
                        ReceiverTab.LISTEN -> ListenPane(state, controls, onMute)
                        ReceiverTab.SIGNAL -> SignalPane(state.detail.plots)
                        ReceiverTab.HISTORY -> HistoryPane(state, controls)
                        ReceiverTab.CONTROLS -> ControlsPane(state, controls)
                        null -> Text("This role has no receiver activity to display.")
                    }
                    if (state.actionStatus.isNotBlank()) Text(state.actionStatus, Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                        color = MaterialTheme.colorScheme.error)
                }
            }
            OutlinedButton(onClick = onDisconnect) { Text("Disconnect") }
        }
    }
}

@Composable
private fun LivePane(state: ListeningState) {
    val data = state.detail
    Text(data.system ?: "No system identified", style = MaterialTheme.typography.titleMedium)
    data.health?.let { health ->
        Text(if (health.up) "Receiver running · ${health.input}" else "Receiver idle")
        if (health.throttled) Text("The host tab is being throttled.")
        health.lastDecodeMs?.let { Text("Last decode ${it / 1000}s ago") }
    }
    Text("Current calls", style = MaterialTheme.typography.titleMedium)
    if (data.liveCalls.isEmpty()) Text("No current calls")
    for (call in data.liveCalls) Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp)) {
            Text(call.group, style = MaterialTheme.typography.titleSmall)
            call.radio?.let { Text(it) }
        }
    }
}

@Composable
private fun ListenPane(state: ListeningState, controls: ListeningService.ControlsBinder?, mute: () -> Unit) {
    val role = state.role ?: return
    Text("Bandwidth", style = MaterialTheme.typography.titleMedium)
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (mode in Bandwidth.entries.filter { it != Bandwidth.AUDIO || role.hasAudio }.filter { it != Bandwidth.TEXT || role.live }) {
            FilterChip(selected = mode == state.bandwidth, onClick = { controls?.bandwidth(mode) }, label = { Text(mode.label) })
        }
    }
    if (!role.hasAudio) return
    Button(onClick = mute) { Text(if (state.muted) "Unmute" else "Mute") }
    Text("Volume ${(state.volume * 100).toInt()}%")
    Slider(value = state.volume, onValueChange = { controls?.volume(it) }, modifier = Modifier.semantics { contentDescription = "Volume" })
    if (state.talkgroups.isNotEmpty()) Text("Audible: ${state.talkgroups.joinToString()}")
    Text("Receive talkgroups", style = MaterialTheme.typography.titleMedium)
    var only by remember(state.choice) { mutableStateOf(state.choice.ids != null) }
    var ids by remember(state.choice) { mutableStateOf(state.choice.ids.orEmpty().joinToString(", ")) }
    var mix by remember(state.choice) { mutableStateOf(state.choice.mix) }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        FilterChip(!only, { only = false }, label = { Text("All allowed") })
        FilterChip(only, { only = true }, label = { Text("Only these") })
    }
    val selected = ids.split(',').map(String::trim).filter(String::isNotEmpty)
    val valid = selected.size <= 256 && selected.all { it.toIntOrNull()?.let { id -> id in 0..0xffffff } == true }
    if (only) {
        OutlinedTextField(ids, { ids = it.take(2304) }, label = { Text("Talkgroup IDs, separated by commas") }, modifier = Modifier.fillMaxWidth(),
            isError = !valid, supportingText = { Text("Leave empty to receive no talkgroups.") })
        val names = state.detail.names.entries.take(30)
        if (names.isNotEmpty()) Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for ((id, name) in names) FilterChip(id.toString() in selected, {
                ids = if (id.toString() in selected) selected.filterNot { it == id.toString() }.joinToString(", ")
                else (selected + id.toString()).joinToString(", ")
            }, label = { Text(name) })
        }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        FilterChip(!mix, { mix = false }, label = { Text("Priority audio") })
        FilterChip(mix, { mix = true }, label = { Text("Mix calls") })
    }
    Button(enabled = !state.actionBusy && (!only || valid), onClick = {
        controls?.receive(ReceiveChoice(if (only) selected.map(String::toInt).toSet() else null, mix))
    }) { Text("Apply receive settings") }
    val effective = state.detail.effective.ids
    Text(if (effective == null) "Receiver: all allowed talkgroups" else "Receiver: ${effective.sorted().joinToString().ifBlank { "no talkgroups" }}")
}

@Composable
private fun SignalPane(plots: Map<String, Plot>) {
    val color = MaterialTheme.colorScheme.primary
    for ((name, plot) in plots.toSortedMap()) {
        Text(name.replaceFirstChar(Char::uppercase), style = MaterialTheme.typography.titleMedium)
        Canvas(Modifier.fillMaxWidth().height(145.dp).semantics { contentDescription = "$name plot" }) {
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

@Composable
private fun HistoryPane(state: ListeningState, controls: ListeningService.ControlsBinder?) {
    Button(onClick = { controls?.history(false) }, enabled = !state.actionBusy) { Text("Load recent events") }
    if (state.detail.historyLoaded && state.detail.history.isEmpty()) Text("No events available.")
    for (event in state.detail.history) Text(event)
    if (state.detail.before != null) OutlinedButton(onClick = { controls?.history(true) }, enabled = !state.actionBusy) { Text("Load older events") }
}

@Composable
private fun ControlsPane(state: ListeningState, controls: ListeningService.ControlsBinder?) {
    val detail = state.detail
    var frequency by remember { mutableStateOf("") }
    var hold by remember { mutableStateOf("") }
    val locked = detail.lockHolder != null && !detail.lockIsMine
    val actionsEnabled = !state.actionBusy && !locked && detail.health?.busy != true
    Text(detail.lockHolder?.let { if (detail.lockIsMine) "You hold the controls" else "Locked by $it" } ?: "Controls are unlocked")
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (!detail.lockIsMine) OutlinedButton(enabled = !state.actionBusy, onClick = { controls?.lock("request") }) { Text("Request controls") }
        if (detail.lockIsMine) OutlinedButton(enabled = !state.actionBusy, onClick = { controls?.lock("release") }) { Text("Release controls") }
        if (locked && state.role?.allows("members.manage") == true) OutlinedButton(enabled = !state.actionBusy,
            onClick = { controls?.lock("takeover") }) { Text("Take over") }
    }
    if (state.role?.allows("control.session") == true && detail.receivers.size > 1) {
        Text("Receiver", style = MaterialTheme.typography.titleMedium)
        for (receiver in detail.receivers) FilterChip(selected = receiver.id == detail.target?.id, enabled = !state.actionBusy,
            onClick = { controls?.receiver(receiver.id) }, label = { Text(receiver.name) })
    }
    if (canTune(state)) {
        val hertz = frequency.toDoubleOrNull()?.takeIf { it.isFinite() && it > 0 && it <= MAX_RECEIVER_HZ / 1_000_000.0 }
            ?.times(1_000_000)?.roundToLong()?.takeIf { it > 0 }
        OutlinedTextField(frequency, { frequency = it.take(14) }, label = { Text("Frequency (MHz)") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), singleLine = true)
        Button(enabled = actionsEnabled && hertz != null, onClick = { controls?.control("rtl_set_freq", hertz) }) { Text("Tune") }
    }
    if (canTrunk(state)) {
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(enabled = actionsEnabled, onClick = { controls?.control("trunk_set", 1) }) { Text("Enable trunking") }
            OutlinedButton(enabled = actionsEnabled, onClick = { controls?.control("trunk_set", 0) }) { Text("Disable trunking") }
        }
        val talkgroup = hold.toLongOrNull()?.takeIf { it in 1..0xffffff }
        OutlinedTextField(hold, { hold = it.take(8) }, label = { Text("Hold talkgroup") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), singleLine = true)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(enabled = actionsEnabled && talkgroup != null, onClick = { controls?.control("tg_hold_set", talkgroup) }) { Text("Hold") }
            OutlinedButton(enabled = actionsEnabled, onClick = { controls?.control("tg_hold_set", 0) }) { Text("Release hold") }
        }
    }
    if (canManageSession(state)) {
        val health = detail.health ?: return
        if (health.armed && !health.up) Button(enabled = actionsEnabled, onClick = { controls?.control("session.start") }) { Text("Start decoder") }
        if (health.up) OutlinedButton(enabled = actionsEnabled, onClick = { controls?.control("quit") }) { Text("Stop decoder") }
    }
}
