// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*
import java.nio.charset.CharacterCodingException
import kotlin.time.TimeSource

internal data class Role(val name: String, val hasAudio: Boolean, val live: Boolean = false, val encryption: Boolean = false,
    val permissions: Set<String> = emptySet()) {
    fun allows(permission: String) = permission in permissions
}

internal interface SessionListener {
    suspend fun admitted(role: Role)
    fun roleChanged(role: Role)
    fun audible(calls: List<CallLabel>)
    fun opusSamples(samples: Long)
    fun negotiated(receivingAudio: Boolean)
    fun frame(frame: JsonObject, role: Role)
    fun spectrum(frame: ByteArray)
}

internal class RemoteSession(private val peer: RtcPeer, private val listener: SessionListener) {
    private val replies = mutableMapOf<String, CompletableDeferred<JsonObject>>()
    private var mode = Bandwidth.LOW
    private var nowPlaying: NowPlaying? = null

    fun bandwidth(next: Bandwidth) {
        peer.send(message("mode") { put("mode", next.wire) })
        if (next in setOf(Bandwidth.TEXT, Bandwidth.AUDIO) || mode in setOf(Bandwidth.TEXT, Bandwidth.AUDIO)) nowPlaying?.clear()
        mode = next
    }

    suspend fun request(type: String, fields: JsonObjectBuilder.() -> Unit): JsonObject {
        val id = nonce()
        val reply = CompletableDeferred<JsonObject>()
        replies[id] = reply
        try {
            peer.send(message(type) { put("id", id); fields() })
            val result = withTimeoutOrNull(8_000) { reply.await() }
                ?: throw RemoteFailure(Failure.NETWORK, "The receiver did not answer this action.")
            if (result.label("type") == "error" || (result.label("type") == "reply" && !result.flag("ok"))) {
                throw RemoteFailure(Failure.REFUSED, "The receiver refused this action.")
            }
            return result
        } finally { replies.remove(id) }
    }

    suspend fun authenticate(hostKey: String, identity: DeviceIdentity, offer: String, answer: String, bandwidth: Bandwidth, choice: ReceiveChoice) {
        mode = bandwidth
        val clientNonce = nonce()
        val hostFp = fingerprint(answer)
        peer.send(message("hello") {
            put("clientKey", identity.publicKey); put("nonce", clientNonce); put("name", DEVICE_NAME); put("mode", bandwidth.wire)
        })
        val hello = expect("host_hello")
        checkProtocol {
            require(hello.keys == setOf("v", "type", "hostKey", "nonce", "signature"))
            require(hello.token("hostKey", 87..87) == hostKey)
            val hostNonce = hello.token("nonce", 22..43)
            val proof = hostStatement(hostFp, clientNonce, hostNonce, hostKey, identity.publicKey)
            if (!verifySignature(hostKey, proof, hello.token("signature", 86..86))) {
                throw RemoteFailure(Failure.PROTOCOL, "The receiver did not prove the identity in the invite.")
            }
            val signature = identity.sign(clientStatement(hostFp, fingerprint(offer), clientNonce, hostNonce, hostKey, identity.publicKey, bandwidth.wire, choice))
            peer.send(message("auth") {
                put("signature", signature)
                put("receivePreferences", choice.fields())
            })
        }
    }

    suspend fun listen(answer: String): Unit = coroutineScope {
        val ready = expect("ready")
        var role = checkProtocol { ready.role() }
        val playing = NowPlaying(role)
        nowPlaying = playing
        listener.admitted(role)
        listener.frame(ready, role)
        val hostFp = fingerprint(answer)
        var audioNegotiated = false
        launch {
            while (true) {
                delay(1_000)
                if (role.hasAudio && audioNegotiated) peer.decodedOpusSamples()?.let(listener::opusSamples)
            }
        }
        launch { for (spectrum in peer.plotFrames) listener.spectrum(spectrum) }
        var ping = 0L
        while (true) {
            waitForPingInterval(ping) { frame ->
                when (frame.text("type", 32)) {
                    "ready" -> {
                        role = frame.role()
                        playing.updateRole(role)
                        listener.roleChanged(role)
                    }
                    "receive_state", "receivers" -> listener.audible(playing.message(frame))
                    "audible" -> if (mode != Bandwidth.TEXT) listener.audible(playing.message(frame))
                    "live", "names" -> if (mode != Bandwidth.AUDIO && mode != Bandwidth.TEXT) listener.audible(playing.message(frame))
                    "rtc" -> {
                        require(frame.keys == setOf("v", "type", "kind", "sdp") && frame.text("kind", 6) == "offer")
                        val sdp = frame.text("sdp", 32 * 1024)
                        require(fingerprint(sdp) == hostFp)
                        val localAnswer = peer.answerAudio(sdp)
                        peer.send(message("rtc") { put("kind", "answer"); put("sdp", localAnswer) })
                        audioNegotiated = peer.receivesAudio()
                        listener.negotiated(audioNegotiated)
                    }
                    "error" -> frame.stopError()?.let { throw it }
                    "health", "lock_state", "event_remove", "reply", "history_page", "recording_access" -> Unit
                    "pong" -> Unit
                    else -> throw protocolFailure()
                }
                if (frame.label("type") in setOf("reply", "history_page", "error")) frame.label("id")?.let { replies[it]?.complete(frame) }
                listener.frame(frame, role)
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
    val granted = permissions.map { it.jsonPrimitive.content }.toSet()
    return Role(role.text("name", 64), AUDIO_PERMISSION in granted, "live.view" in granted,
        "live.encryption" in granted, granted)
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
