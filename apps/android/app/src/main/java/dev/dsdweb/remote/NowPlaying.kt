// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.serialization.json.*

internal data class CallLabel(val group: String, val system: String?, val radio: String?, val callId: String? = null)
internal data class MediaLabels(val title: String, val subtitle: String)

internal fun mediaLabels(calls: List<CallLabel>): MediaLabels? {
    if (calls.isEmpty()) return null
    val systems = calls.map { it.system }.distinct()
    return MediaLabels(
        calls.map { it.group }.distinct().joinToString(" / "),
        if (systems.size == 1) listOfNotNull(systems.single(), calls.mapNotNull { it.radio }.distinct()
            .joinToString(" / ").ifBlank { null }).joinToString(" · ")
        else calls.map { listOfNotNull(it.group, it.system, it.radio).joinToString(" · ") }.joinToString(" / "),
    )
}

/** Correlates only the host's filtered frames. A current slot or system cannot identify delayed audio. */
internal class NowPlaying(private var role: Role) {
    private data class Heard(val id: String?, val slot: Int, val group: Int, val name: String?, val privateCall: Boolean, val encrypted: Boolean)
    private data class Seen(val slot: Int, val group: Int, val system: String?, val radio: String?, val privateCall: Boolean, val encrypted: Boolean)

    private val seen = LinkedHashMap<String, Seen>()
    private var heard = emptyList<Heard>()
    private var names = emptyMap<Int, String>()
    private var system: SystemLabel? = null
    private var receiver: Pair<String, Long?>? = null
    private var revision: Long? = null

    fun updateRole(next: Role) {
        role = next
        clear()
    }

    fun message(frame: JsonObject): List<CallLabel> {
        when (frame.label("type")) {
            "audible" -> heard = if (role.hasAudio && frame.id("delayMs", 120_000) != null) frame.objects("calls", 256).mapNotNull {
                val group = it.id("tg_id") ?: return@mapNotNull null
                val slot = it.id("slot", 7) ?: return@mapNotNull null
                val encrypted = it.flag("enc")
                if (encrypted && (!role.encryption || !it.flag("decrypted"))) return@mapNotNull null
                Heard(it.label("callId", 128), slot, group, it.label("tg_text"), it.isPrivateCall(), encrypted)
            } else emptyList()
            "names" -> if (role.hasAudio) names = frame.objects("talkgroups", 1000).mapNotNull {
                val id = it.id("id") ?: return@mapNotNull null
                val name = it.label("name", 49) ?: return@mapNotNull null
                id to name
            }.toMap()
            "live" -> if (role.hasAudio && role.live) live(frame)
            "receivers" -> frame.label("current")?.let { current ->
                val next = current to frame.number("selection")
                if (receiver != null && receiver != next) clear()
                receiver = next
            }
            "receive_state" -> frame.obj("receive")?.number("revision")?.let { next ->
                if (revision == null || next > revision!!) {
                    heard = emptyList()
                    seen.clear()
                    revision = next
                }
            }
        }
        // For simultaneous calls, show the names independently without guessing which radio belongs to which group.
        return heard.map { call ->
            val match = if (role.live) seen[call.id]?.takeIf {
                it.slot == call.slot && it.group == call.group && it.privateCall == call.privateCall && it.encrypted == call.encrypted
            } else null
            CallLabel(callTargetLabel(call.group, call.name, call.privateCall, names), match?.system, match?.radio, call.id)
        }.distinct()
    }

    fun clear() {
        seen.clear()
        heard = emptyList()
        names = emptyMap()
        system = null
        revision = null
    }

    private fun live(frame: JsonObject) {
        val data = frame.obj("data") ?: return
        when (frame.label("topic")) {
            "system" -> system = identifiedSystem(data)
            "call" -> for (slot in data.objects("slots", 16)) {
                val id = slot.label("callId", 128) ?: continue
                if (slot.id("state", 2) != 2) continue
                val encrypted = slot.flag("enc")
                if (encrypted && (!role.encryption || !slot.flag("decrypted"))) continue
                val group = slot.id("tg_id") ?: continue
                val index = slot.id("slot", 7) ?: continue
                val privateCall = slot.isPrivateCall()
                val prior = seen[id]?.takeIf { it.slot == index && it.group == group && it.privateCall == privateCall && it.encrypted == encrypted }
                // Remember the system at the first matching live frame, never backfill with a later system.
                val protocol = slot.label("protocol_label")?.uppercase().orEmpty()
                val currentSystem = system?.takeIf { protocol.isBlank() || protocol.startsWith(it.protocol) }?.label
                val originalSystem = if (prior == null) currentSystem else prior.system
                val radio = slot.label("src_label") ?: slot.label("src_text")
                    ?: slot.id("src_id")?.takeIf { it > 0 }?.let { "Radio $it" }
                seen[id] = Seen(index, group, originalSystem, radio, privateCall, encrypted)
                if (seen.size > 256) seen.remove(seen.keys.first())
            }
        }
    }
}

internal data class SystemLabel(val protocol: String, val label: String, val descriptor: String?, val id: String?)

internal fun identifiedSystem(data: JsonObject): SystemLabel? {
    val identity = data.obj("identity") ?: return null
    val family = identity.id("family", 9)
    val protocol = when (family) { 2 -> "P25"; 1 -> "DMR"; 3 -> "NXDN"; else -> return null }
    val alias = identity.label("site_text")
    val code = when (family) {
        2 -> identity.id("sysid", 0xfff)?.let { Triple("SYS", "System ID", hex(it)) }
            ?: identity.id("nac", 0xfff)?.let { Triple("NAC", "NAC", hex(it)) }
        1 -> identity.id("dmr_net")?.let { Triple("Net", "Network ID", "$it") }
            ?: identity.id("dmr_t3_syscode")?.let { Triple("System", "System ID", "$it") }
            ?: identity.id("color_code", 15)?.let { Triple("CC", "Color code", "$it") }
        3 -> identity.id("nxdn_sys")?.let { Triple("System", "System ID", "$it") }
            ?: identity.id("ran", 63)?.let { Triple("RAN", "RAN", "$it") }
        else -> null
    }
    val label = alias ?: code?.let { "$protocol ${it.first} ${it.third}" } ?: return null
    return SystemLabel(protocol, label, code?.second, code?.third)
}

private fun hex(value: Int) = value.toString(16).uppercase().padStart(3, '0')
internal fun JsonObject.isPrivateCall() = number("kind") == 3L || label("kind") == "private"
internal fun callTargetLabel(id: Int, text: String?, privateCall: Boolean, names: Map<Int, String>) =
    if (privateCall) text ?: "Destination radio $id" else names[id] ?: text ?: "Talkgroup $id"
internal fun JsonObject.obj(key: String) = this[key] as? JsonObject
internal fun JsonObject.objects(key: String, limit: Int) = (this[key] as? JsonArray)?.take(limit)?.filterIsInstance<JsonObject>().orEmpty()
internal fun JsonObject.id(key: String, max: Int = 0xffffff) = number(key)?.takeIf { it in 0..max.toLong() }?.toInt()
internal fun JsonObject.number(key: String) = (this[key] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull
internal fun JsonObject.flag(key: String) = this[key] == JsonPrimitive(true)
internal fun JsonObject.label(key: String, max: Int = 64) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
    ?.take(max)?.filterNot(Char::isISOControl)?.trim()?.ifBlank { null }
