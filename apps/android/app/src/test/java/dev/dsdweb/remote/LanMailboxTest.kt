// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.*
import org.junit.Test
import java.net.InetAddress

class LanMailboxTest {
    @Test fun usesTheRequestedOriginAndDistinguishesHostRefusalFromOriginRefusal() = runBlocking {
        val appOrigin = "https://app.example.test"
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val serverTls = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val clientTls = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        MockWebServer().use { server ->
            server.useHttps(serverTls.sslSocketFactory(), false)
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            val receiver = Receiver("", "Fixture", "https://127.0.0.1:${server.port}", appOrigin)
            val client = OkHttpClient.Builder().sslSocketFactory(clientTls.sslSocketFactory(), clientTls.trustManager).build()
            val mailbox = LanMailbox(client)

            server.enqueue(MockResponse().addHeader("Access-Control-Allow-Origin", appOrigin).setBody(FIXTURE_ANSWER))
            assertEquals(readAnswer(FIXTURE_ANSWER), mailbox.exchange(receiver, "dsdweb-pair1.fixture"))
            val request = server.takeRequest()
            assertEquals("POST", request.method)
            assertEquals("/lan-pair/offer", request.path)
            assertEquals(appOrigin, request.getHeader("Origin"))
            assertEquals("dsdweb-pair1.fixture", request.body.readUtf8())

            server.enqueue(MockResponse().setResponseCode(403))
            assertEquals(Failure.ORIGIN, failure { mailbox.exchange(receiver, "fixture") }.reason)
            server.enqueue(MockResponse().setResponseCode(403).addHeader("Access-Control-Allow-Origin", appOrigin))
            assertEquals(Failure.REFUSED, failure { mailbox.exchange(receiver, "fixture") }.reason)
            assertEquals(Failure.TLS, failure { LanMailbox().exchange(receiver, "fixture") }.reason)
        }
    }

    private suspend fun failure(block: suspend () -> Unit): RemoteFailure {
        try { block() } catch (failure: RemoteFailure) { return failure }
        throw AssertionError("Expected a remote failure")
    }
}
