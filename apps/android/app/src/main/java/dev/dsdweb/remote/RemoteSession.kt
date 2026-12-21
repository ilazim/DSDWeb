// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*
import java.nio.charset.CharacterCodingException
import kotlin.time.TimeSource

internal data class Role(val name: String, val hasAudio: Boolean)

internal interface SessionListener {
    suspend fun admitted(role: Role)
    fun roleChanged(role: Role)
    fun audible(talkgroups: List<String>)
    fun opusSamples(samples: Long)
    fun negotiated()
}

internal class RemoteSession(private val peer: RtcPeer, private val listener: SessionListener) {
    suspend fun authenticate(receiver: Receiver, identity: DeviceIdentity, offer: String, answer: String) {
        val clientNonce = nonce()
        val hostFp = fingerprint(answer)
        peer.send(message("hello") {
            put("clientKey", identity.publicKey); put("nonce", clientNonce); put("name", DEVICE_NAME); put("mode", BANDWIDTH_MODE)
        })
        val hello = expect("host_hello")
        checkProtocol {
            require(hello.keys == setOf("v", "type", "hostKey", "nonce", "signature"))
            require(hello.token("hostKey", 87..87) == receiver.hostKey)
            val hostNonce = hello.token("nonce", 22..43)
            val proof = hostStatement(hostFp, clientNonce, hostNonce, receiver.hostKey, identity.publicKey)
            if (!verifySignature(receiver.hostKey, proof, hello.token("signature", 86..86))) {
                throw RemoteFailure(Failure.PROTOCOL, "The receiver did not prove the identity in the invite.")
            }
            val signature = identity.sign(clientStatement(hostFp, fingerprint(offer), clientNonce, hostNonce, receiver.hostKey, identity.publicKey))
            peer.send(message("auth") {
                put("signature", signature)
                putJsonObject("receivePreferences") {
                    putJsonObject("selection") { put("kind", "allAllowed") }
                    put("audioMode", "priority")
                }
            })
        }
    }

    suspend fun listen(answer: String): Unit = coroutineScope {
        val ready = expect("ready")
        var role = checkProtocol { ready.role() }
        listener.admitted(role)
        val hostFp = fingerprint(answer)
        var audioNegotiated = false
        launch {
            while (true) {
                delay(1_000)
                if (role.hasAudio && audioNegotiated) peer.decodedOpusSamples()?.let(listener::opusSamples)
            }
        }
        var ping = 0L
        while (true) {
            waitForPingInterval(ping) { frame ->
                when (frame.text("type", 32)) {
                    "ready" -> {
                        role = frame.role()
                        listener.roleChanged(role)
                    }
                    "receive_state", "receivers" -> listener.audible(emptyList())
                    "audible" -> if (role.hasAudio) listener.audible(frame.talkgroups())
                    "rtc" -> {
                        require(frame.keys == setOf("v", "type", "kind", "sdp") && frame.text("kind", 6) == "offer")
                        val sdp = frame.text("sdp", 32 * 1024)
                        require(fingerprint(sdp) == hostFp)
                        val localAnswer = peer.answerAudio(sdp)
                        peer.send(message("rtc") { put("kind", "answer"); put("sdp", localAnswer) })
                        audioNegotiated = true
                        listener.negotiated()
                    }
                    "error" -> frame.stopError()?.let { throw it }
                    "live", "health", "names", "lock_state", "event_remove", "reply", "history_page", "recording_access" -> Unit
                    "pong" -> Unit
                    else -> throw protocolFailure()
                }
            }
            ping++
            peer.send(message("ping") { put("t", ping) })
        }
    }

    // Wait for the matching authenticated pong before the next ping. Frames interleaved with it still get processed.
    private suspend fun waitForPingInterval(ping: Long, process: suspend (JsonObject) -> Unit) {
        val deadline = TimeSource.Monotonic.markNow()
        var pong = ping == 0L
        while (true) {
            val remaining = 10_000 - deadline.elapsedNow().inWholeMilliseconds
            val frame = if (remaining > 0) withTimeoutOrNull(remaining) { next() } else null
            if (frame == null) {
                if (pong) return
                throw routeFailure()
            }
            checkProtocol {
                if (frame.text("type", 32) == "pong" && frame.integer("t") == ping) pong = true
                process(frame)
            }
        }
    }

    private suspend fun expect(type: String): JsonObject {
        val frame = withTimeoutOrNull(10_000) { next() } ?: throw routeFailure()
        return checkProtocol {
            if (frame.text("type", 32) == "error") throw frame.stopError(handshake = true) ?: protocolFailure()
            if (frame.text("type", 32) != type) throw protocolFailure()
            frame
        }
    }

    private suspend fun next(): JsonObject = readHostFrame(peer.receive())
}

internal fun readHostFrame(bytes: ByteArray): JsonObject = checkProtocol {
    require(bytes.size <= RELIABLE_BYTES)
    parseObject(bytes).also {
        if (it.integer("v") != VERSION.toLong()) throw RemoteFailure(Failure.PROTOCOL, "Expected DSDWeb Remote protocol v$VERSION.")
        it.text("type", 32)
    }
}

private val knownPermissions = setOf("live.view", "live.spectrum", "live.encryption", "audio.listen", "audio.talkgroups",
    "audio.decrypted", "audio.record", "history.events", "history.recordings", "control.tune", "control.trunking",
    "control.lists", "control.session", "members.manage")

private fun JsonObject.role(): Role {
    require(keys == setOf("v", "type", "role", "receive"))
    val role = getValue("role").jsonObject
    require(role.keys == setOf("name", "permissions"))
    val permissions = role.getValue("permissions").jsonArray
    require(permissions.size <= knownPermissions.size && permissions.all { it.jsonPrimitive.isString && it.jsonPrimitive.content in knownPermissions })
    val receive = getValue("receive").jsonObject
    require(receive.keys == setOf("revision", "effectiveSelection", "audioMode") && receive.integer("revision") >= 0)
    require(receive.text("audioMode", 8) in setOf("priority", "mix"))
    val selection = receive.getValue("effectiveSelection").jsonObject
    when (selection.text("kind", 10)) {
        "allAllowed" -> require(selection.keys == setOf("kind"))
        "only" -> {
            require(selection.keys == setOf("kind", "ids"))
            val ids = selection.getValue("ids").jsonArray
            require(ids.size <= 256 && ids.all {
                val number = it.jsonPrimitive
                !number.isString && number.intOrNull?.let { id -> id in 0..0xffffff } == true
            })
            require(ids.distinct().size == ids.size)
        }
        else -> throw protocolFailure()
    }
    return Role(role.text("name", 64), JsonPrimitive(AUDIO_PERMISSION) in permissions)
}

private fun JsonObject.talkgroups(): List<String> {
    require(integer("delayMs") in 0..120_000)
    val calls = getValue("calls").jsonArray
    require(calls.size <= 256)
    return calls.map {
        val call = it.jsonObject
        val id = call.integer("tg_id").also { require(it in 0..0xffffff) }
        require(call.integer("slot") in 0..7)
        if ("tg_text" in call) call.text("tg_text", 64).ifBlank { "Talkgroup $id" } else "Talkgroup $id"
    }.distinct()
}

internal fun JsonObject.stopError(handshake: Boolean = false): RemoteFailure? {
    val error = getValue("error").jsonObject
    val code = error.text("code", 32)
    val description = error.text("message", 200)
    if ("id" in this || (!handshake && code != "denied")) return null
    val reason = when {
        code == "denied" && description in setOf("This device no longer has access.", "Invite access has expired.") -> Failure.REVOKED
        code == "denied" || code == "unauthorized" -> Failure.REFUSED
        else -> Failure.PROTOCOL
    }
    return RemoteFailure(reason, "The receiver stopped the connection. $description")
}

private inline fun <T> checkProtocol(block: () -> T): T = try { block() }
catch (_: IllegalArgumentException) { throw protocolFailure() }
catch (_: NoSuchElementException) { throw protocolFailure() }
catch (_: CharacterCodingException) { throw protocolFailure() }

private fun protocolFailure() = RemoteFailure(Failure.PROTOCOL, "The receiver sent an invalid DSDWeb Remote message.")
