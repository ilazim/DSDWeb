// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.serialization.json.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.zip.Deflater
import java.util.zip.DeflaterOutputStream
import java.util.zip.Inflater
import java.util.zip.InflaterInputStream

internal const val VERSION = 3
internal const val RELIABLE_BYTES = 128 * 1024
internal const val SIGNAL_BYTES = 16 * 1024
private const val MAX_SDP = 32 * 1024
private const val INVITE_PREFIX = "dsdweb-invite1."
private const val RECEIVER_INVITE_PREFIX = "dsdweb-invite2."
private const val PAIR_PREFIX = "dsdweb-pair1."
private const val ANSWER_PREFIX = "dsdweb1."
internal const val DEVICE_NAME = "DSDWeb Android"
internal const val BANDWIDTH_MODE = "low"
internal const val AUDIO_PERMISSION = "audio.listen"

internal enum class Failure { INVITE, ORIGIN, REFUSED, REVOKED, BUSY, PROTOCOL, TLS, NETWORK, NO_ROUTE, STORAGE }

internal class RemoteFailure(val reason: Failure, message: String, cause: Throwable? = null) : IOException(message, cause) {
    val retryable get() = reason == Failure.NETWORK || reason == Failure.NO_ROUTE || reason == Failure.BUSY
}

internal data class Receiver(val hostKey: String, val label: String, val endpoint: String, val origin: String)
internal data class LanInvite(val receiver: Receiver, val id: String, val expires: Long?)
internal enum class ConnectionMode(val display: String) { RECEIVER("Receiver invite"), INTERNET("Internet"), LAN("LAN") }
internal class InternetInvite(val token: String, val hostKey: String)
internal class ReceiverInvite(val host: String, val id: String, val label: String, val endpoint: String?, val mailbox: String?, val expires: Long?) {
    val lan get() = endpoint?.let { Receiver(host, label, it, it) }
}

private val base64Chars = Regex("[A-Za-z0-9_-]+")
private val spaces = Regex("[\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+")
private val noControls = Regex("[^\\x00-\\x1f\\x7f]*")
private val joinFragment = Regex("[#&]join=([^&\\s]+)")
private val fingerprintLine = Regex("a=fingerprint:(\\S+) ([0-9a-fA-F:]+)")
private val random = SecureRandom()

internal fun base64(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
internal fun unbase64(text: String): ByteArray {
    require(base64Chars.matches(text))
    return Base64.getUrlDecoder().decode(text)
}

internal fun nonce(size: Int = 16): String = base64(ByteArray(size).also(random::nextBytes))

private val hostedKey = Regex("[A-Za-z0-9_-]{22,64}\\.B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]")
internal const val MAX_INVITE_INPUT = 4096
private fun invitePayload(input: String): String = (joinFragment.find(input.trim())?.groupValues?.get(1) ?: input).replace(spaces, "")

internal fun inviteMode(input: String): ConnectionMode {
    if (input.length > MAX_INVITE_INPUT) throw RemoteFailure(Failure.INVITE, "This invite is too long.")
    val payload = invitePayload(input)
    if (payload.startsWith(RECEIVER_INVITE_PREFIX)) return ConnectionMode.RECEIVER
    if (payload.startsWith(INVITE_PREFIX)) return ConnectionMode.LAN
    if (hostedKey.matches(payload)) return ConnectionMode.INTERNET
    throw RemoteFailure(Failure.INVITE, "Paste or scan a DSDWeb Internet or LAN invite. Internet invites must include the receiver key.")
}

/** Only a complete unified token triggers while pasting in the editable field. Verification is done by the service. */
internal fun completeReceiverInvite(input: String): Boolean {
    if (input.length > MAX_INVITE_INPUT) return false
    val payload = invitePayload(input)
    if (!payload.startsWith(RECEIVER_INVITE_PREFIX) || payload.length > 2048) return false
    return runCatching { parseObject(unbase64(payload.removePrefix(RECEIVER_INVITE_PREFIX))).token("s", 86..86) }.isSuccess
}

internal fun parseInternetInvite(input: String): InternetInvite {
    require(inviteMode(input) == ConnectionMode.INTERNET)
    val (token, key) = invitePayload(input).split('.')
    return InternetInvite(token, key)
}

internal fun statement(context: String, vararg fields: String): ByteArray {
    val buffer = ByteArrayOutputStream()
    DataOutputStream(buffer).use { output ->
        for (value in listOf(context, *fields)) {
            val bytes = value.toByteArray()
            output.writeInt(bytes.size)
            output.write(bytes)
        }
    }
    return buffer.toByteArray()
}

internal fun hostStatement(hostFp: String, clientNonce: String, hostNonce: String, host: String, client: String) =
    statement("dsdweb-remote/v$VERSION/host", hostFp, clientNonce, hostNonce, host, client)

internal fun clientStatement(hostFp: String, clientFp: String, clientNonce: String, hostNonce: String, host: String, client: String,
    mode: String = BANDWIDTH_MODE, choice: ReceiveChoice = ReceiveChoice()) =
    statement("dsdweb-remote/v$VERSION/client", hostFp, clientFp, clientNonce, hostNonce, host, client,
        mode, if (choice.mix) "mix" else "priority", if (choice.ids == null) "allAllowed" else "only",
        *choice.ids.orEmpty().sorted().map(Int::toString).toTypedArray())

internal fun parseInvite(input: String, configuredOrigin: String, now: Long = System.currentTimeMillis()): LanInvite {
    val text = (joinFragment.find(input)?.groupValues?.get(1) ?: input).replace(spaces, "")
    if (text.length > 2048 || !text.startsWith(INVITE_PREFIX)) {
        throw RemoteFailure(Failure.INVITE, "Paste a DSDWeb offline LAN invite or link.")
    }
    val (receiver, id, expires) = try {
        val wire = parseObject(unbase64(text.removePrefix(INVITE_PREFIX)))
        require(wire.keys == setOf("v", "h", "r", "l", "i", "e", "a", "s") && wire.integer("v") == 1L)
        val host = wire.token("h", 87..87)
        val role = wire.text("r", 32).also { require(it.matches(Regex("[a-z][a-z0-9_-]{0,31}"))) }
        val label = wire.text("l", 64).also { require(noControls.matches(it)) }
        val id = wire.token("i", 16..43)
        val expires = if (wire["e"] == JsonNull) null else wire.integer("e").also { require(it in 0..9_007_199_254_740_991L) }
        val endpoint = wire.text("a", 250)
        val verified = verifySignature(host, statement("dsdweb-remote/v1/invite", host, role, label, id,
            expires.toString(), endpoint), wire.token("s", 86..86))
        if (!verified) throw RemoteFailure(Failure.INVITE, "The invite signature is invalid.")
        if (expires != null && expires <= now) throw RemoteFailure(Failure.INVITE, "This invite has expired.")
        val url = exactOrigin(endpoint)
        LanInvite(Receiver(host, label, url, url), id, expires)
    } catch (failure: RemoteFailure) {
        throw failure
    } catch (_: IllegalArgumentException) {
        throw RemoteFailure(Failure.INVITE, "The invite does not contain a valid HTTPS LAN bridge and receiver key.")
    } catch (_: java.nio.charset.CharacterCodingException) {
        throw RemoteFailure(Failure.INVITE, "The invite text is invalid.")
    }
    val origin = configuredOrigin.trim().takeIf(String::isNotEmpty)?.let {
        try { exactOrigin(it) }
        catch (_: IllegalArgumentException) { throw RemoteFailure(Failure.ORIGIN, "Enter the exact HTTPS browser app origin without a path.") }
    } ?: receiver.origin
    return LanInvite(receiver.copy(origin = origin), id, expires)
}

internal fun parseReceiverInvite(input: String, now: Long = System.currentTimeMillis()): ReceiverInvite {
    if (inviteMode(input) != ConnectionMode.RECEIVER) throw RemoteFailure(Failure.INVITE, "Paste a DSDWeb receiver invite.")
    try {
        val text = invitePayload(input)
        require(text.length <= 2048)
        val wire = parseObject(unbase64(text.removePrefix(RECEIVER_INVITE_PREFIX)))
        val keys = setOf("v", "h", "r", "l", "i", "e", "s")
        require(wire.keys.containsAll(keys) && (wire.keys - keys).all { it == "a" || it == "m" } && wire.integer("v") == 2L)
        val host = wire.token("h", 87..87)
        val role = wire.text("r", 32).also { require(it.matches(Regex("[a-z][a-z0-9_-]{0,31}"))) }
        val label = wire.text("l", 64).also { require(noControls.matches(it)) }
        val id = wire.token("i", 16..43)
        val expires = if (wire["e"] == JsonNull) null else wire.integer("e").also { require(it in 0..9_007_199_254_740_991L) }
        val endpoint = if ("a" in wire) wire.text("a", 250) else null
        val mailbox = if ("m" in wire) wire.text("m", 36).also { require(isWireUuid(it)) } else null
        require(endpoint != null || mailbox != null)
        if (!verifySignature(host, statement("dsdweb-remote/v2/invite", host, role, label, id, expires.toString(),
                endpoint.orEmpty(), mailbox.orEmpty()), wire.token("s", 86..86))) {
            throw RemoteFailure(Failure.INVITE, "The invite signature is invalid.")
        }
        if (expires != null && expires <= now) throw RemoteFailure(Failure.INVITE, "This invite has expired.")
        if (endpoint != null) require(exactOrigin(endpoint) == endpoint)
        return ReceiverInvite(host, id, label, endpoint, mailbox, expires)
    } catch (error: RemoteFailure) { throw error }
    catch (_: IllegalArgumentException) { throw RemoteFailure(Failure.INVITE, "This receiver invite is invalid.") }
    catch (_: java.nio.charset.CharacterCodingException) { throw RemoteFailure(Failure.INVITE, "The invite text is invalid.") }
}

private val wireUuid = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", RegexOption.IGNORE_CASE)
internal fun isWireUuid(value: String) = wireUuid.matches(value) || value == "00000000-0000-0000-0000-000000000000" ||
    value.equals("ffffffff-ffff-ffff-ffff-ffffffffffff", ignoreCase = true)

private fun exactOrigin(text: String): String {
    val url = text.toHttpUrl()
    val origin = url.toString().removeSuffix("/")
    require(url.isHttps)
    require(origin.length <= 250 && (text == origin || text == "$origin/"))
    require(url.username.isEmpty() && url.password.isEmpty() && url.encodedPath == "/" && url.query == null && url.fragment == null)
    return origin
}

internal fun fingerprint(sdp: String): String {
    val found = sdp.lineSequence().mapNotNull(fingerprintLine::matchEntire).map { match ->
        require(match.groupValues[1].equals("sha-256", ignoreCase = true))
        match.groupValues[2].replace(":", "").lowercase()
    }.toSet()
    return found.singleOrNull()?.takeIf { it.length == 64 } ?: throw IllegalArgumentException("Invalid SDP fingerprint")
}

internal fun pairOffer(sdp: String, hostKey: String, inviteId: String?, identity: DeviceIdentity): String {
    require(sdp.length in 1..MAX_SDP)
    fingerprint(sdp)
    val digest = base64(MessageDigest.getInstance("SHA-256").digest(sdp.toByteArray()))
    val signed = statement("dsdweb-remote/v1/pair", digest, identity.publicKey, hostKey, DEVICE_NAME, inviteId.orEmpty())
    val body = buildJsonObject {
        put("v", 1); put("k", identity.publicKey); put("h", hostKey); put("n", DEVICE_NAME)
        if (inviteId != null) put("i", inviteId)
        put("sdp", sdp); put("s", identity.sign(signed))
    }
    val bytes = ByteArrayOutputStream()
    val deflater = Deflater(Deflater.DEFAULT_COMPRESSION, true)
    try { DeflaterOutputStream(bytes, deflater).use { it.write(body.toString().toByteArray()) } }
    finally { deflater.end() }
    return (PAIR_PREFIX + base64(bytes.toByteArray())).also { require(it.length <= SIGNAL_BYTES) }
}

internal fun readAnswer(text: String): String {
    require(text.length <= SIGNAL_BYTES)
    val code = text.replace(spaces, "")
    require(code.startsWith(ANSWER_PREFIX))
    val inflater = Inflater(true)
    val wire = try {
        InflaterInputStream(unbase64(code.removePrefix(ANSWER_PREFIX)).inputStream(), inflater).use { input ->
            val bytes = ByteArrayOutputStream()
            val chunk = ByteArray(4096)
            while (true) {
                val n = input.read(chunk)
                if (n < 0) break
                require(bytes.size() + n <= MAX_SDP * 2)
                bytes.write(chunk, 0, n)
            }
            parseObject(bytes.toByteArray())
        }
    } finally { inflater.end() }
    require(wire.keys == setOf("type", "sdp") && wire.text("type", 6) == "answer")
    return wire.text("sdp", MAX_SDP).also { fingerprint(it) }
}

internal fun message(type: String, fields: JsonObjectBuilder.() -> Unit = {}) = buildJsonObject {
    put("v", VERSION)
    put("type", type)
    fields()
}

internal fun parseObject(raw: ByteArray): JsonObject =
    Json.parseToJsonElement(raw.decodeToString(throwOnInvalidSequence = true)).jsonObject

private fun JsonObject.primitive(key: String, string: Boolean): JsonPrimitive {
    val value = this[key] as? JsonPrimitive
    require(value != null && value != JsonNull && value.isString == string)
    return value
}

internal fun JsonObject.text(key: String, max: Int): String = primitive(key, true).content.also { require(it.length <= max) }
internal fun JsonObject.integer(key: String): Long = primitive(key, false).long
internal fun JsonObject.token(key: String, lengths: IntRange): String = text(key, lengths.last).also {
    require(it.length in lengths && base64Chars.matches(it))
}
