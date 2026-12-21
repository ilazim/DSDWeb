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
        val data = ReceiverData(target = ReceiverTarget("main", 0), system = "Old system", lockHolder = "Controller")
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

    private fun ReceiverData.feed(json: String) = update(parseObject(json.toByteArray()), operator, Bandwidth.LOW)
}
