// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.serialization.json.*

internal enum class Bandwidth(val wire: String, val label: String) { FULL("full", "Full"), LOW("low", "Low"), AUDIO("audio", "Audio only"), TEXT("text", "Text only") }
internal data class ReceiveChoice(val ids: Set<Int>? = null, val mix: Boolean = false) {
    fun fields() = buildJsonObject {
        putJsonObject("selection") {
            put("kind", if (ids == null) "allAllowed" else "only")
            if (ids != null) putJsonArray("ids") { ids.sorted().forEach { add(it) } }
        }
        put("audioMode", if (mix) "mix" else "priority")
    }
}

internal data class ReceiverTarget(val id: String, val revision: Long) {
    fun json() = buildJsonObject { put("receiver", id); put("selection", revision) }
}

internal data class ReceiverEntry(val id: String, val name: String)
internal data class Simultaneous(val enabled: Boolean, val active: Boolean)
internal data class ReceiverHealth(val id: String, val name: String, val up: Boolean, val input: String, val busy: Boolean, val armed: Boolean,
    val hasSessionControls: Boolean,
    val throttled: Boolean, val lastDecodeMs: Long?, val recovery: String? = null, val standard: Boolean = true,
    val decoderMode: String? = null, val idle: Boolean = false, val modes: List<String> = emptyList(), val simultaneous: Simultaneous? = null)
internal data class LiveCall(val group: String, val radio: String?, val id: Int, val privateCall: Boolean, val callId: String?)
internal data class Plot(val kind: String, val seq: Long, val points: List<Float>, val samplesPerSymbol: Int)
internal data class ReceiverData(
    val target: ReceiverTarget? = null, val receivers: List<ReceiverEntry> = emptyList(), val health: ReceiverHealth? = null,
    val system: SystemLabel? = null, val liveCalls: List<LiveCall> = emptyList(), val names: Map<Int,String> = emptyMap(),
    val trunkFollowing: Boolean? = null, val heldTalkgroup: Long? = null,
    val effective: ReceiveChoice = ReceiveChoice(), val receiveRevision: Long = -1, val plots: Map<String, Plot> = emptyMap(),
    val lockHolder: String? = null, val lockIsMine: Boolean = false,
    val history: List<String> = emptyList(), val before: Long? = null, val historyLoaded: Boolean = false,
) {
    // A single-receiver host sends health without a receivers announcement; its initial selection is zero.
    val controlTarget: ReceiverTarget? get() = target ?: health?.let { ReceiverTarget(it.id, 0) }
}

internal fun ReceiverData.update(frame: JsonObject, role: Role, mode: Bandwidth): ReceiverData = when (frame.label("type")) {
    "receivers" -> {
        val id = frame.label("current")
        val next = frame.number("selection")?.let { revision -> id?.let { ReceiverTarget(it, revision) } }
        val initial = target == null && next?.revision == 0L && (health == null || health.id == next.id)
        val base = if (target == next || initial) this else ReceiverData()
        base.copy(target = next, receivers = frame.objects("list", 16).mapNotNull { value ->
            val entry = value.label("id") ?: return@mapNotNull null
            ReceiverEntry(entry, value.label("name") ?: entry)
        })
    }
    "health" -> {
        val receiver = frame.obj("receiver")
        val id = receiver?.label("id")
        if (id == null || (target != null && id != target.id)) this else {
            val controls = frame.obj("controls")
            val session = controls?.obj("session")?.takeIf { role.allows("control.session") }
            val armed = session?.flag("armed") == true
            val up = frame.flag("up")
            val recovery = frame.label("recovery")
            val busy = session?.flag("busy") == true || recovery == "retrying"
            val standard = controls?.boolean("standard") != false
            val settings = session?.obj("simultaneous")?.takeIf { armed }?.let { value ->
                val enabled = value.boolean("enabled") ?: return@let null
                val active = value.boolean("active") ?: return@let null
                Simultaneous(enabled, active)
            }
            val modes = (session?.get("modes") as? JsonArray)?.take(32)?.mapNotNull { value ->
                (value as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it in decoderModes }
            }.orEmpty()
            copy(health = ReceiverHealth(id, receiver.label("name") ?: "Receiver", frame.flag("up"), frame.label("input") ?: "none",
                busy, armed, session != null, frame.flag("throttled"), frame.number("lastDecodeAgoMs"), recovery, standard,
                session?.label("mode", 32), session?.flag("idle") == true && !up && !busy, modes, settings),
                system = system.takeIf { up }, liveCalls = if (up) liveCalls else emptyList(),
                trunkFollowing = trunkFollowing.takeIf { up && standard }, heldTalkgroup = heldTalkgroup.takeIf { up && standard })
        }
    }
    "live" -> if (!role.live || mode == Bandwidth.AUDIO) this else frame.obj("data")?.let { data ->
        when (frame.label("topic")) {
            "system" -> copy(system = identifiedSystem(data))
            "status" -> copy(trunkFollowing = data.boolean("trunking") ?: trunkFollowing)
            "call" -> copy(liveCalls = data.objects("slots", 16).filter { it.id("state", 2) == 2 }
                .filter { !it.flag("enc") || role.encryption }.mapNotNull { slot ->
                    val group = slot.id("tg_id") ?: return@mapNotNull null
                    LiveCall(callTargetLabel(group, slot.label("tg_text"), slot.isPrivateCall(), names),
                        slot.label("src_label") ?: slot.label("src_text") ?: slot.id("src_id")?.takeIf { it > 0 }?.let { "Radio $it" },
                        group, slot.isPrivateCall(), slot.label("callId", 128))
                }.distinct())
            else -> this
        }
    } ?: this
    "names" -> if (mode != Bandwidth.AUDIO && (role.live || role.hasAudio)) copy(names = frame.objects("talkgroups", 1000).mapNotNull {
        val id = it.id("id") ?: return@mapNotNull null
        it.label("name", 49)?.let { name -> id to name }
    }.toMap()) else this
    "receive_state", "ready" -> frame.obj("receive")?.let { receive ->
        val revision = receive.number("revision") ?: -1
        if (revision <= receiveRevision) this else readChoice(receive)?.let { choice ->
            copy(effective = choice, receiveRevision = revision, liveCalls = emptyList(), history = emptyList(), before = null, historyLoaded = false)
        }
    } ?: this
    "lock_state" -> frame.obj("state")?.obj("holder").let { holder ->
        copy(lockHolder = holder?.let { it.label("name") ?: "Another controller" }, lockIsMine = holder?.flag("you") == true)
    }
    else -> this
}

internal fun JsonObject.boolean(key: String): Boolean? = (get(key) as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull

internal val decoderModes = mapOf("auto" to "Auto", "p25-phase1" to "P25 Phase 1", "p25-phase2" to "P25 Phase 2", "dmr" to "DMR",
    "nxdn48" to "NXDN48", "nxdn96" to "NXDN96", "dstar" to "D-STAR", "ysf" to "YSF", "dpmr" to "dPMR", "m17" to "M17",
    "edacs" to "EDACS", "provoice" to "ProVoice", "tetra" to "TETRA")

internal fun readChoice(value: JsonObject): ReceiveChoice? {
    val selection = value.obj("effectiveSelection") ?: return null
    val ids = when (selection.label("kind")) {
        "allAllowed" -> null
        "only" -> (selection["ids"] as? JsonArray)?.take(256)?.mapNotNull { (it as? JsonPrimitive)?.takeUnless(JsonPrimitive::isString)
            ?.intOrNull?.takeIf { id -> id in 0..0xffffff } }?.toSet() ?: return null
        else -> return null
    }
    return ReceiveChoice(ids, value.label("audioMode") == "mix")
}

internal fun readHistory(frame: JsonObject): List<String> = frame.objects("items", 200).mapNotNull { row ->
    val target = row.id("target_id")?.takeIf { it > 0 }?.let { "Talkgroup $it" }
    val source = row.label("src_label") ?: row.label("src_str") ?: row.id("source_id")?.takeIf { it > 0 }?.let { "Radio $it" }
    val description = listOfNotNull(row.label("event_time"), target, source, row.label("text", 160))
    description.takeIf { it.isNotEmpty() }?.joinToString(" · ")
}

internal fun parsePlot(bytes: ByteArray, target: ReceiverTarget?): Plot? = runCatching {
    val frame = readHostFrame(bytes)
    require(frame.label("type") == "spectrum")
    require(if (target == null) frame.number("selection") == null && frame.label("receiver") in setOf(null, "main")
        else frame.label("receiver") == target.id && frame.number("selection") == target.revision)
    val kind = requireNotNull(frame.label("kind"))
    require(kind in setOf("spectrum", "constellation", "eye"))
    val data = unbase64(requireNotNull(frame.label("bins", 8192)))
    require(data.size in 2..2048)
    val points = data.map { value ->
        val unsigned = value.toInt() and 0xff
        if (kind == "spectrum") unsigned / 255f else ((unsigned - 128) / 127f).coerceIn(-1f, 1f)
    }
    Plot(kind, requireNotNull(frame.number("seq")).also { require(it >= 0) }, points, frame.id("samplesPerSymbol", 1024) ?: 0)
}.getOrNull()
