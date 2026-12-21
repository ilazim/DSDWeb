// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.net.Proxy
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal class LanMailbox(private val client: OkHttpClient = OkHttpClient.Builder()
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .proxy(Proxy.NO_PROXY)
    // The unchanged bridge may long-poll for 25 seconds while the browser answers.
    .readTimeout(28, TimeUnit.SECONDS)
    .callTimeout(30, TimeUnit.SECONDS)
    .build()) {

    suspend fun exchange(receiver: Receiver, body: String): String = suspendCancellableCoroutine { continuation ->
        val request = Request.Builder().url("${receiver.endpoint}/lan-pair/offer")
            .header("Origin", receiver.origin)
            .post(body.toRequestBody("text/plain; charset=utf-8".toMediaType()))
            .build()
        val call = client.newCall(request)
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(networkFailure(e))

            override fun onResponse(call: Call, response: Response) {
                val result = runCatching { response.use { read(it) } }
                result.fold(continuation::resume) { failure ->
                    continuation.resumeWithException(
                        if (failure is IOException && failure !is RemoteFailure) networkFailure(failure) else failure,
                    )
                }
            }
        })
    }

    private fun read(response: Response): String {
        val acceptedOrigin = response.header("Access-Control-Allow-Origin") == response.request.header("Origin")
        return when (response.code) {
            200 -> {
                if (!acceptedOrigin) throw RemoteFailure(Failure.ORIGIN, "The bridge did not confirm the configured browser origin.")
                val source = response.body?.source() ?: throw RemoteFailure(Failure.PROTOCOL, "The bridge sent no answer.")
                if (source.request(SIGNAL_BYTES + 1L)) throw RemoteFailure(Failure.PROTOCOL, "The bridge answer is too large.")
                try { readAnswer(source.readUtf8()) }
                catch (_: IllegalArgumentException) { throw RemoteFailure(Failure.PROTOCOL, "The bridge sent an invalid answer.") }
                catch (_: IOException) { throw RemoteFailure(Failure.PROTOCOL, "The bridge sent an invalid answer.") }
            }
            403 -> if (acceptedOrigin) {
                throw RemoteFailure(Failure.REFUSED, "The receiver refused this invite or device. Check sharing and access with its owner.")
            } else {
                throw RemoteFailure(Failure.ORIGIN, "The bridge refused the browser origin. Enter the exact origin configured on the bridge.")
            }
            429, in 500..599 -> throw RemoteFailure(Failure.NETWORK, "The receiver did not answer. Check that sharing is on.")
            else -> throw RemoteFailure(Failure.PROTOCOL, "The bridge rejected the request (HTTP ${response.code}).")
        }
    }

    private fun networkFailure(error: IOException) = if (error is SSLException) {
        RemoteFailure(Failure.TLS, "The bridge certificate is not trusted for this address.")
    } else {
        RemoteFailure(Failure.NETWORK, "Cannot reach the HTTPS bridge. Check Wi-Fi and local network access.", error)
    }
}
