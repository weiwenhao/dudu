package app.dudu.android

import app.dudu.android.data.*
import org.junit.Assert.*
import org.junit.Test

class SessionActivityTest {
    @Test fun activityClockFreezesWhenTheCatalogStopsRunning() {
        val member = json("activity" to "running", "timing" to json(
            "settledMs" to 1200, "active" to json("since" to 2000, "through" to 3000)))
        assertEquals(4200L, member.subagentElapsed(5000))
        member.put("activity", "completed")
        assertEquals(2200L, member.subagentElapsed(5000))
        assertTrue(member.subagentCompleted())
        assertFalse(member.subagentRunning())
    }

    @Test fun olderAnswersHaveNoInventedElapsedTimeAndUseTheOriginalState() {
        val member = json("state" to "working")
        assertTrue(member.subagentRunning())
        assertNull(member.subagentElapsed(5000))
        member.put("session", json("backgroundOnly" to true))
        assertFalse(member.subagentRunning())
        member.put("activity", "completed")
        assertTrue(member.subagentCompleted())
    }

    @Test fun dependenciesOnlyBlockPendingTasks() {
        val task = json("status" to "pending", "ready" to false)
        assertTrue(task.sharedTaskBlocked())
        task.put("ready", true)
        assertFalse(task.sharedTaskBlocked())
        task.put("ready", false).put("status", "completed")
        assertFalse(task.sharedTaskBlocked())
    }
}
