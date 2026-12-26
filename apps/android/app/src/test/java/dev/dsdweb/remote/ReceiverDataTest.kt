// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import org.junit.Assert.*
import org.junit.Test

class ReceiverDataTest {
    private val operator = Role("Operator", true, live = true, permissions = setOf("control.tune", "control.session"))

    @Test fun singleReceiverUsesHealthForControlsButWaitsForARealSessionCapability() {
        val data = ReceiverData().feed("""{"type":"health","receiver":{"id":"main","name":"Main"},"up":true,"input":"rtl-sdr"}""")
        val state = ListeningState(role = operator, detail = data)
        assertEquals(ReceiverTarget("main", 0), data.controlTarget)
        assertTrue(hasReceiverControls(state))
        assertTrue(canTune(state))
        assertFalse(canManageSession(state))
    }

    @Test fun changingReceiversDropsControlAndDisplayStateUntilNewHealthArrives() {
        val data = ReceiverData(target = ReceiverTarget("main", 0), system = SystemLabel("P25", "Old system", null, null), lockHolder = "Controller")
            .feed("""{"type":"receivers","current":"other","selection":1,"list":[{"id":"other","name":"Other"}]}""")
            .feed("""{"type":"health","receiver":{"id":"main","name":"Main"},"up":true,"input":"rtl-sdr"}""")
        assertEquals(ReceiverTarget("other", 1), data.controlTarget)
        assertNull(data.system)
        assertNull(data.lockHolder)
        assertNull(data.health)
        val oldPlot = """{"v":$VERSION,"type":"spectrum","kind":"spectrum","seq":1,"receiver":"main","selection":0,"bins":"AAE"}""".toByteArray()
        assertNotNull(parsePlot(oldPlot, ReceiverTarget("main", 0)))
        assertNull(parsePlot(oldPlot, data.target))
    }

    @Test fun decoderConfigurationRequiresTheGrantedLockAndAuthoritativeIdleHealth() {
        val health = """{"type":"health","receiver":{"id":"main","name":"Main"},"up":false,"input":"none","controls":{"session":{"armed":true,"busy":false,"idle":true,"mode":"dmr","modes":["dmr","p25-phase1","unknown"],"simultaneous":{"enabled":false,"active":false}}}}"""
        val ready = ReceiverData(lockIsMine = true).feed(health)
        assertEquals(listOf("dmr", "p25-phase1"), ready.health?.modes)
        assertEquals(Simultaneous(false, false), ready.health?.simultaneous)
        assertTrue(canConfigureDecoder(ListeningState(role = operator, detail = ready)))
        assertFalse(canConfigureDecoder(ListeningState(role = operator, detail = ready.copy(lockIsMine = false))))
        for (frame in listOf(health.replace("\"up\":false", "\"up\":true"), health.replace("\"busy\":false", "\"busy\":true"),
            health.replace("\"idle\":true", "\"idle\":false"), health.replace("\"armed\":true", "\"armed\":false"))) {
            assertFalse(canConfigureDecoder(ListeningState(role = operator, detail = ready.feed(frame))))
        }
        val listener = Role("Listener", true, live = true)
        val limited = ready.update(parseObject(health.toByteArray()), listener, Bandwidth.FULL)
        assertNull(limited.health?.decoderMode)
        assertNull(limited.health?.simultaneous)
        assertFalse(canConfigureDecoder(ListeningState(role = listener, detail = limited)))
    }

    private fun ReceiverData.feed(json: String) = update(parseObject(json.toByteArray()), operator, Bandwidth.LOW)
}
