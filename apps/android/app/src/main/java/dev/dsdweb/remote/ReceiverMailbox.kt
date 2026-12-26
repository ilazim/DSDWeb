// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*
import java.io.IOException
import java.security.MessageDigest

internal fun hostedPairingId(inviteId: String, receiver: String, attempt: String, relay: Boolean): String = base64(
    MessageDigest.getInstance("SHA-256").digest("dsdweb/receiver-attempt/v1:$inviteId:$receiver:$attempt:$relay".toByteArray()),
)

/** Each hosted attempt uses a fresh mailbox credential, and both routes use the same device key. */
internal class ReceiverMailbox(private val internet: InternetMailbox, private val invite: ReceiverInvite) {
    private val receiver = checkNotNull(invite.mailbox)
    private class Attempt(val credential: String = nonce(32), var id: String? = null)
    private val attempts = mutableListOf<Attempt>()
    private var directAnswer: Attempt? = null

    suspend fun exchange(offer: String, identity: DeviceIdentity, relay: Boolean): String {
        val attempt = Attempt().also(attempts::add)
        try {
            val answer = withTimeoutOrNull(35_000) {
                val opened = call("open_attempt", attempt, opening = true) {
                    put("host_key", invite.host); put("invite_token", invite.id); put("use_relay", relay)
                }
                if (opened == JsonNull) throw denied()
                if (opened.jsonObject.flag("busy")) throw RemoteFailure(Failure.BUSY, "The receiver mailbox is busy. Try again shortly.")
                val id = opened.jsonObject.text("id", 36).also { require(isWireUuid(it)) }
                attempt.id = id
                val binding = hostedPairingId(invite.id, receiver, id, relay)
                val accepted = call("submit_offer", attempt) { put("description", pairOffer(offer, invite.host, binding, identity)) }
                if (accepted != JsonPrimitive(true)) throw denied()
                awaitAnswer(attempt)
            } ?: throw RemoteFailure(Failure.NETWORK, "The receiver did not answer over Internet signaling.")
            if (!relay) directAnswer = attempt
            return answer
        } catch (_: IllegalArgumentException) {
            throw RemoteFailure(Failure.PROTOCOL, "The receiver mailbox sent an invalid response.")
        }
    }

    private suspend fun awaitAnswer(attempt: Attempt): String {
        while (true) {
            val result = call("read_answer", attempt)
            if (result == JsonNull) throw denied()
            val row = result.jsonObject
            when (row.text("state", 9)) {
                "open", "queued", "claimed" -> delay(500)
                "cancelled", "denied" -> throw denied()
                "answered" -> {
                    try { return readAnswer(row.text("answer", SIGNAL_BYTES)) }
                    catch (_: IOException) { throw RemoteFailure(Failure.PROTOCOL, "The receiver mailbox sent an invalid answer.") }
                }
                else -> throw IllegalArgumentException("Invalid answer state")
            }
        }
    }

    suspend fun relay(): Relay? {
        val receipt = directAnswer ?: return null
        return withTimeoutOrNull(2_000) {
            try { parseRelay(call("guest_relay", receipt)) } catch (_: IOException) { null }
        }
    }

    suspend fun release() {
        val pending = attempts.toList()
        attempts.clear()
        directAnswer = null
        withContext(NonCancellable) {
            withTimeoutOrNull(2_000) {
                for (attempt in pending) try { call("cancel", attempt) } catch (_: IOException) { }
            }
        }
    }

    private suspend fun call(action: String, attempt: Attempt, opening: Boolean = false,
        fields: JsonObjectBuilder.() -> Unit = {}): JsonElement = internet.receiverRpc("remote_receiver_$action", buildJsonObject {
        put("receiver", receiver); put("credential", attempt.credential)
        if (!opening) put("attempt", attempt.id)
        fields()
    })

    // An unavailable attempt does not prove a saved membership was revoked. The host handshake can say so explicitly.
    private fun denied() = RemoteFailure(Failure.REFUSED, "The receiver refused this invite or device. Check sharing and access with its owner.")
}
