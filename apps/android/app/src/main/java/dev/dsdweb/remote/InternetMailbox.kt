// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.security.MessageDigest
import java.time.OffsetDateTime
import java.util.UUID
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal class InternetAccess(val scope: String, val hostKey: String, val credential: String,
    val pendingToken: String?, val serverId: String? = null, val label: String = "", val expires: Long? = null)

internal class Relay(val urls: List<String>, val username: String, val credential: String)

private class RpcError(val status: Int, val code: String) : IOException()

internal class InternetMailbox(
    origin: String = BuildConfig.INTERNET_URL,
    private val key: String = BuildConfig.INTERNET_PUBLISHABLE_KEY,
    private val client: OkHttpClient = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).callTimeout(8, TimeUnit.SECONDS).build(),
) {
    private val base = origin.toHttpUrl().also { require(it.isHttps) }
    val project = base.toString()

    suspend fun claim(access: InternetAccess, identity: DeviceIdentity): InternetAccess {
        val token = checkNotNull(access.pendingToken)
        val scope = buildJsonObject {
            put("invite_token", token); put("expected_host_key", access.hostKey)
            put("client_key", identity.publicKey); put("credential", access.credential)
        }
        val proof = identity.sign(inviteClaimStatement(access.hostKey, identity.publicKey, token, access.credential))
        val result = try {
            withTimeoutOrNull(35_000) {
                var value = rpc("remote_claim_invite", buildJsonObject {
                    scope.forEach { (field, value) -> put(field, value) }
                    put("device_proof", proof)
                })
                while (value == JsonNull) {
                    delay(1_000)
                    value = rpc("remote_invite_claim_status", scope)
                }
                value
            } ?: throw RemoteFailure(Failure.NETWORK, "The receiver did not accept the invite in time. Keep sharing on and try again.")
        } catch (error: RpcError) {
            if (error.code == "22023") throw RemoteFailure(Failure.REFUSED, "This Internet invite is invalid, expired, already used, or revoked.")
            throw publicError(error)
        }
        return parseInternetResponse {
            val info = result.jsonObject
            if (info.token("host_key", 87..87) != access.hostKey) throw RemoteFailure(Failure.PROTOCOL, "The Internet receiver key does not match the invite.")
            val id = info.text("server_id", 36).also { require(UUID.fromString(it).toString() == it) }
            val expires = if (info["expires_at"] == JsonNull) null else OffsetDateTime.parse(info.text("expires_at", 64)).toInstant().toEpochMilli()
            InternetAccess(access.scope, access.hostKey, access.credential, null, id, info.text("name", 64), expires)
        }
    }

    suspend fun exchange(access: InternetAccess, offer: String, identity: DeviceIdentity): String {
        val request = nonce()
        val payload = pairOffer(offer, access.hostKey, request, identity)
        try {
            rpc("remote_send_invite_offer", buildJsonObject {
                put("credential", access.credential); put("request_id", request); put("description", payload)
            })
        } catch (error: RpcError) {
            if (error.code != "22023") throw publicError(error)
            if (presence(access) == null) throw unavailable()
            throw RemoteFailure(Failure.BUSY, "An Internet connection request is already pending.")
        }
        val answer = withTimeoutOrNull(35_000) {
            var result: String? = null
            while (result == null) {
                val value = try {
                    rpc("remote_take_invite_answer", buildJsonObject {
                        put("credential", access.credential); put("request_id", request)
                    })
                } catch (error: RpcError) { throw publicError(error) }
                if (value != JsonNull) result = parseInternetResponse {
                    require(value.jsonPrimitive.isString)
                    val sdp = value.jsonPrimitive.content
                    require(sdp.length in 1..32 * 1024)
                    fingerprint(sdp)
                    sdp
                }
                if (result == null) delay(1_000)
            }
            result
        }
        if (answer != null) return answer
        throw when (presence(access)) {
            null -> unavailable()
            true -> RemoteFailure(Failure.NETWORK, "The Internet receiver is online but did not answer this device.")
            false -> RemoteFailure(Failure.NETWORK, "The Internet receiver did not answer. It may be offline or sharing may be off.")
        }
    }

    private suspend fun presence(access: InternetAccess): Boolean? {
        val result = try { rpc("remote_invite_presence", buildJsonObject { put("credential", access.credential) }) }
        catch (error: RpcError) { throw publicError(error) }
        return if (result == JsonNull) null else parseInternetResponse {
            require(!result.jsonPrimitive.isString)
            result.jsonPrimitive.boolean
        }
    }

    suspend fun relay(access: InternetAccess): Relay? = withTimeoutOrNull(2_000) {
        try {
            parseRelay(rpc("remote_invite_relay_credentials", buildJsonObject {
                put("receiver", checkNotNull(access.serverId)); put("credential", access.credential)
            }))
        } catch (_: IOException) { null }
    }

    suspend fun receiverRpc(name: String, body: JsonObject): JsonElement = try { rpc(name, body) }
    catch (error: RpcError) {
        if (error.status == 408) throw RemoteFailure(Failure.NETWORK, "The receiver mailbox timed out.")
        throw publicError(error)
    }

    private suspend fun rpc(name: String, body: JsonObject): JsonElement = suspendCancellableCoroutine { continuation ->
        val url = base.newBuilder().addPathSegments("rest/v1/rpc").addPathSegment(name).build()
        val request = Request.Builder().url(url).header("apikey", key).header("Accept", "application/json")
            .post(body.toString().toRequestBody("application/json".toMediaType())).build()
        val call = client.newCall(request)
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(internetNetwork(e))
            override fun onResponse(call: Call, response: Response) {
                val result = runCatching { response.use { readRpc(it) } }
                result.fold(continuation::resume) { error ->
                    continuation.resumeWithException(if (error is IOException && error !is RpcError && error !is RemoteFailure) internetNetwork(error) else error)
                }
            }
        })
    }
}

internal fun inviteClaimStatement(hostKey: String, deviceKey: String, token: String, credential: String): ByteArray {
    fun digest(text: String) = MessageDigest.getInstance("SHA-256").digest(text.toByteArray())
        .joinToString("") { "%02x".format(it) }
    return statement("dsdweb-remote/v1/invite-claim", hostKey, deviceKey, digest(token), digest(credential))
}

private fun readRpc(response: Response): JsonElement {
    val source = response.body?.source()
    if (source?.request(65_537) == true) throw RemoteFailure(Failure.PROTOCOL, "The Internet mailbox response is too large.")
    val body = source?.readUtf8().orEmpty()
    if (!response.isSuccessful) {
        val code = runCatching { Json.parseToJsonElement(body).jsonObject.text("code", 16) }.getOrDefault("")
        throw RpcError(response.code, code)
    }
    return if (body.isBlank()) JsonNull else parseInternetResponse { Json.parseToJsonElement(body) }
}

private fun publicError(error: RpcError) = when {
    error.status == 429 || error.code == "54000" -> RemoteFailure(Failure.BUSY, "The Internet mailbox or receiver is busy. Try again shortly.")
    error.status >= 500 -> RemoteFailure(Failure.NETWORK, "Cannot reach the Internet mailbox.")
    error.status == 401 || error.status == 403 -> RemoteFailure(Failure.REFUSED, "The Internet mailbox did not accept this request.")
    else -> RemoteFailure(Failure.PROTOCOL, "The Internet mailbox rejected this request (HTTP ${error.status}).")
}

private fun internetNetwork(error: IOException) = if (error is SSLException) {
    RemoteFailure(Failure.TLS, "The Internet mailbox HTTPS certificate is not trusted.")
} else RemoteFailure(Failure.NETWORK, "Cannot reach the Internet mailbox.", error)

private fun unavailable() = RemoteFailure(Failure.REVOKED, "Saved Internet access has expired or was revoked.")

private inline fun <T> parseInternetResponse(block: () -> T): T = try { block() }
catch (_: IllegalArgumentException) { throw RemoteFailure(Failure.PROTOCOL, "The Internet mailbox sent an invalid response.") }
catch (_: NoSuchElementException) { throw RemoteFailure(Failure.PROTOCOL, "The Internet mailbox sent an invalid response.") }
catch (_: java.time.DateTimeException) { throw RemoteFailure(Failure.PROTOCOL, "The Internet mailbox sent an invalid access expiry.") }

private val turn = Regex("turn:([a-z0-9.-]+):([1-9]\\d{0,4})\\?transport=udp")
private val turns = Regex("turns:([a-z0-9.-]+):([1-9]\\d{0,4})\\?transport=tcp")

internal fun parseRelay(value: JsonElement): Relay? = runCatching {
    val relay = value.jsonObject
    val urls = relay.getValue("urls").jsonArray.map { it.jsonPrimitive.also { part -> require(part.isString) }.content }
    require(urls.size == 2 && urls.all { it.length <= 280 })
    val udp = requireNotNull(turn.matchEntire(urls[0])).groupValues
    val tls = requireNotNull(turns.matchEntire(urls[1])).groupValues
    require(udp[1] == tls[1] && udp[2].toInt() <= 65535 && tls[2].toInt() <= 65535)
    val name = relay.text("username", 77)
    val credential = relay.text("credential", 28)
    require(name.matches(Regex("\\d{1,12}:[a-f0-9]{64}")) && credential.matches(Regex("[A-Za-z0-9+/]{27}=")))
    Relay(urls, name, credential)
}.getOrNull()
