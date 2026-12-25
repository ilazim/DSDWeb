// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.*
import org.junit.Test
import java.net.InetAddress
import java.security.KeyPairGenerator
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.TimeUnit

class ReceiverMailboxTest {
    private val receiver = "1bc9f981-e362-4144-8ab4-77f6912f4608"
    private val attempt = "4322ea39-6f6d-4a31-8dde-4fc19ec9de1b"
    private val inviteId = "aF_BRDOP745sCfoeKD4v_Q"
    private val identity = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }
        .generateKeyPair().let { DeviceIdentity(it.public as ECPublicKey, it.private) }

    @Test fun hostedOfferUsesBoundAttemptAndReleasesItsReceipt() = runBlocking {
        withFixture { server, mailbox ->
            server.enqueue(MockResponse().setBody("""{"id":"$attempt"}"""))
            server.enqueue(MockResponse().setBody("true"))
            server.enqueue(MockResponse().setBody("""{"state":"answered","answer":"$FIXTURE_ANSWER"}"""))
            server.enqueue(MockResponse().setBody("null"))
            val sdp = readAnswer(FIXTURE_ANSWER)
            assertEquals(sdp, mailbox.exchange(sdp, identity, relay = false))
            mailbox.release()
            val open = checkNotNull(server.takeRequest(2, TimeUnit.SECONDS))
            assertEquals("/rest/v1/rpc/remote_receiver_open_attempt", open.path)
            assertNull(open.getHeader("Authorization"))
            val fields = parseObject(open.body.readByteArray())
            assertEquals(inviteId, fields.token("invite_token", 16..43))
            assertEquals(identity.publicKey, fields.token("host_key", 87..87))
            assertFalse(fields.flag("use_relay"))
            val credential = fields.token("credential", 43..43)
            for (rpc in listOf("submit_offer", "read_answer", "cancel")) {
                val request = checkNotNull(server.takeRequest(2, TimeUnit.SECONDS))
                assertEquals("/rest/v1/rpc/remote_receiver_$rpc", request.path)
                val body = parseObject(request.body.readByteArray())
                assertEquals(attempt, body.text("attempt", 36))
                assertEquals(credential, body.token("credential", 43..43))
            }
        }
    }

    @Test fun cancellingTheOfferCancelsTheMailboxEvenBeforeAnAttemptIdArrives() = runBlocking {
        withFixture { server, mailbox ->
            server.enqueue(MockResponse().setHeadersDelay(10, TimeUnit.SECONDS).setBody("""{"id":"$attempt"}"""))
            server.enqueue(MockResponse().setBody("null"))
            val child = launch { try { mailbox.exchange(readAnswer(FIXTURE_ANSWER), identity, relay = false) } finally { mailbox.release() } }
            val open = checkNotNull(withContext(Dispatchers.IO) { server.takeRequest(4, TimeUnit.SECONDS) })
            child.cancel()
            child.join()
            val cancel = server.takeRequest(2, TimeUnit.SECONDS)
            assertNotNull(cancel)
            assertEquals("/rest/v1/rpc/remote_receiver_cancel", cancel!!.path)
            val request = parseObject(cancel.body.readByteArray())
            assertEquals(kotlinx.serialization.json.JsonNull, request["attempt"])
            assertEquals(parseObject(open.body.readByteArray())["credential"], request["credential"])
        }
    }

    private suspend fun withFixture(test: suspend (MockWebServer, ReceiverMailbox) -> Unit) {
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val serverTrust = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val clientTrust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        MockWebServer().use { server ->
            server.useHttps(serverTrust.sslSocketFactory(), false)
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            val client = OkHttpClient.Builder().sslSocketFactory(clientTrust.sslSocketFactory(), clientTrust.trustManager)
                .callTimeout(4, TimeUnit.SECONDS).build()
            val internet = InternetMailbox("https://127.0.0.1:${server.port}", "sb_publishable_fixture", client)
            test(server, ReceiverMailbox(internet, ReceiverInvite(identity.publicKey, inviteId, "Fixture", null, receiver, null)))
        }
    }
}
