package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.time.*
import java.util.Locale

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun InlineSchedulePicker(c: ScheduleController, kind: String, close: () -> Unit) {
    val d = c.editor ?: return
    val enabled = !c.busy && !c.loading && c.pending == null && !c.blocked
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        when (kind) {
            "executor" ->
                for (agent in c.agents.filter { it.status != "archived" }) {
                    TextButton(
                        onClick = {
                            c.edit {
                                it.copy(
                                    executorId = agent.id,
                                    modelMode = "default",
                                    model = "",
                                    thinking = agent.thinking,
                                    routeRevision = 0,
                                )
                            }
                            close()
                        },
                        enabled = enabled,
                    ) {
                        Text(
                            agent.name +
                                " · " +
                                if (agent.role == "companion") "Companion" else "Minion"
                        )
                    }
                }
            "date" -> {
                val date = runCatching { LocalDate.parse(d.date) }.getOrDefault(LocalDate.now())
                val state =
                    rememberDatePickerState(
                        initialSelectedDateMillis =
                            date.atStartOfDay().toInstant(ZoneOffset.UTC).toEpochMilli()
                    )
                DatePicker(state = state, showModeToggle = true)
                Button(
                    onClick = {
                        state.selectedDateMillis?.let { millis ->
                            c.edit {
                                it.copy(
                                    date =
                                        Instant.ofEpochMilli(millis)
                                            .atZone(ZoneOffset.UTC)
                                            .toLocalDate()
                                            .toString()
                                )
                            }
                        }
                        close()
                    },
                    enabled = enabled && state.selectedDateMillis != null,
                ) {
                    Text("Use date")
                }
            }
            "time" -> {
                val time = runCatching { LocalTime.parse(d.time) }.getOrDefault(LocalTime.now())
                val state =
                    rememberTimePickerState(
                        initialHour = time.hour,
                        initialMinute = time.minute,
                        is24Hour = local24Hour(LocalPlatformContext.current),
                    )
                TimeInput(state = state)
                Button(
                    onClick = {
                        c.edit {
                            it.copy(
                                time =
                                    String.format(
                                        Locale.ROOT,
                                        "%02d:%02d",
                                        state.hour,
                                        state.minute,
                                    )
                            )
                        }
                        close()
                    },
                    enabled = enabled,
                ) {
                    Text("Use time")
                }
            }
            "zone" -> {
                var query by remember { mutableStateOf("") }
                val zones = remember { ZoneId.getAvailableZoneIds().sorted() }
                OutlinedTextField(
                    query,
                    { query = it },
                    label = { Text("Find a timezone") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                for (zone in
                    zones
                        .filter {
                            query.isNotBlank() && it.contains(query, true) ||
                                query.isBlank() && it == d.zone
                        }
                        .take(15)) TextButton(
                    onClick = {
                        c.edit { it.copy(zone = zone) }
                        close()
                    },
                    enabled = enabled,
                ) {
                    Text(zone)
                }
                if (query.isBlank())
                    Text(
                        "Search for a city or timezone.",
                        style = MaterialTheme.typography.bodySmall,
                        color = Stone,
                    )
            }
        }
        TextButton(onClick = close) { Text("Close choices") }
    }
}
