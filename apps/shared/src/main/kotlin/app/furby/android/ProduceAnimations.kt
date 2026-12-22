package app.furby.android

import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

/**
 * Universal procedural task animations designed in the 100x100 produce-character coordinate space.
 * Every pose and prop anchors relative to each shape's actual body bounds and face anchor so all
 * 36 fruits & vegetables (and the 3 classic shapes) animate naturally without clipping.
 */
enum class ProduceTaskAnimation(val id: String, val label: String) {
    Idle("idle", "Idle"),
    Thinking("thinking", "Thinking"),
    SearchingWeb("searching_web", "Searching the web"),
    BrowsingPage("browsing_page", "Reading a web page"),
    ReadingEmail("reading_email", "Checking emails"),
    WritingEmail("writing_email", "Drafting an email"),
    CreatingImage("creating_image", "Creating a picture"),
    CreatingVideo("creating_video", "Creating a video"),
    MakingPdf("making_pdf", "Making a PDF"),
    WritingDoc("writing_doc", "Writing a document"),
    AnalyzingData("analyzing_data", "Analyzing data & sheets"),
    WritingCode("writing_code", "Writing code"),
    RunningTerminal("running_terminal", "Running commands"),
    ReadingFiles("reading_files", "Reading files"),
    SavingFiles("saving_files", "Saving files"),
    CalendarSchedule("calendar_schedule", "Checking calendar"),
    SettingReminder("setting_reminder", "Setting a reminder"),
    ListeningVoice("listening_voice", "Listening to voice"),
    SpeakingVoice("speaking_voice", "Preparing audio"),
    Remembering("remembering", "Saving to memory"),
    DelegatingMinion("delegating_minion", "Coordinating Minions"),
    ConnectingMcp("connecting_mcp", "Using integrations"),
    BuildingExtension("building_extension", "Building an extension"),
    CheckingWeather("checking_weather", "Checking weather"),
    ShoppingPrices("shopping_prices", "Comparing prices"),
    MapsNavigation("maps_navigation", "Checking directions"),
    Calculating("calculating", "Calculating"),
    WaitingApproval("waiting_approval", "Waiting for approval"),
    CelebratingDone("celebrating_done", "Done!"),
    ;

    companion object {
        val taskEntries: List<ProduceTaskAnimation> = entries.filter { it != Idle }

        fun fromId(id: String): ProduceTaskAnimation =
            entries.firstOrNull { it.id == id } ?: Thinking
    }
}

internal data class ProducePose(
    val offsetX: Float = 0f,
    val offsetY: Float = 0f,
    val rotation: Float = 0f,
    val scaleX: Float = 1f,
    val scaleY: Float = 1f,
    val glanceX: Float = 0f,
    val eyeOffsetY: Float = 0f,
    val blink: Boolean? = null,
)

internal fun inferProduceAnimation(
    run: Run?,
    progressLabel: String? = null,
    recentTools: List<String> = emptyList(),
    needsApproval: Boolean = false,
    voiceRecording: Boolean = false,
): ProduceTaskAnimation {
    if (voiceRecording) return ProduceTaskAnimation.ListeningVoice
    if (needsApproval) return ProduceTaskAnimation.WaitingApproval
    if (run == null) return ProduceTaskAnimation.Idle
    if (run.status == "completed") return ProduceTaskAnimation.CelebratingDone
    if (!run.active) return ProduceTaskAnimation.Idle

    // Inspect most recent tool calls first so the character mirrors live step changes.
    for (rawTool in recentTools.asReversed()) {
        classifySignal(rawTool.lowercase(), isTool = true)?.let { return it }
    }
    progressLabel?.takeIf { it.isNotBlank() }?.let { label ->
        classifySignal(label.lowercase(), isTool = false)?.let { return it }
    }
    if (run.input.isNotBlank()) {
        classifySignal(run.input.lowercase(), isTool = false)?.let { return it }
    }
    return ProduceTaskAnimation.Thinking
}

private fun classifySignal(text: String, isTool: Boolean): ProduceTaskAnimation? {
    val writeHint =
        anyWord(text, "send", "draft", "reply", "compose", "write", "create", "edit", "save", "export", "upload")
    return when {
        anyWord(text, "furby_extensions", "extension", "reload extension", "custom tool") ->
            ProduceTaskAnimation.BuildingExtension
        anyWord(text, "delegate", "minion", "subagent", "handoff", "peer", "spawn_minion") ->
            ProduceTaskAnimation.DelegatingMinion
        anyWord(text, "gmail", "email", "inbox", "mailto", "message-draft", "draft an email") ->
            if (writeHint) ProduceTaskAnimation.WritingEmail else ProduceTaskAnimation.ReadingEmail
        anyWord(text, "pdf", "report.pdf", "export pdf", "make a pdf", "generate pdf") ->
            ProduceTaskAnimation.MakingPdf
        anyWord(text, "video", "veo", "sora", "mp4", "mov", "ffmpeg", "clip", "reel", "animation video") ->
            ProduceTaskAnimation.CreatingVideo
        anyWord(
            text,
            "imagen",
            "dall",
            "flux",
            "generate_image",
            "create_image",
            "image-gen",
            "draw ",
            "illustration",
            "picture",
            "poster",
            "logo",
            "photo of",
        ) -> ProduceTaskAnimation.CreatingImage
        anyWord(text, "calendar", "gcal", "appointment", "meeting", "availability", "event") ->
            ProduceTaskAnimation.CalendarSchedule
        anyWord(text, "reminder", "remind me", "alarm", "schedule", "cron", "timer", "watch") ->
            ProduceTaskAnimation.SettingReminder
        anyWord(text, "web_search", "brave", "exa", "perplexity", "tavily", "google_search") ->
            ProduceTaskAnimation.SearchingWeb
        anyWord(text, "browser", "playwright", "puppeteer", "webfetch", "fetch_url", "scrape") ->
            ProduceTaskAnimation.BrowsingPage
        anyWord(text, "weather", "forecast", "temperature", "rain", "humidity") ->
            ProduceTaskAnimation.CheckingWeather
        anyWord(text, "map", "directions", "route", "navigate ", "navigation", "nearby", "distance", "traffic", "flight") ->
            ProduceTaskAnimation.MapsNavigation
        anyWord(text, "price", "shop", "amazon", "buy", "cart", "deal", "product", "order") ->
            ProduceTaskAnimation.ShoppingPrices
        anyWord(text, "spreadsheet", "gsheets", "excel", "csv", "xlsx", "chart", "analytics", "dataset", "table") ->
            ProduceTaskAnimation.AnalyzingData
        anyWord(text, "voice", "tts", "speak", "narration", "podcast", "audio") ->
            if (anyWord(text, "transcribe", "listen", "hear")) ProduceTaskAnimation.ListeningVoice
            else ProduceTaskAnimation.SpeakingVoice
        anyWord(text, "memory", "memories", "remember", "recall", "memorize") ->
            ProduceTaskAnimation.Remembering
        isTool && anyWord(text, "mcp", "composio") -> ProduceTaskAnimation.ConnectingMcp
        anyWord(text, "bash", "exec", "shell", "terminal", "npm ", "gradle", "pytest", "command") ->
            ProduceTaskAnimation.RunningTerminal
        anyWord(text, "web_search", "brave", "exa", "perplexity", "tavily", "google_search", "search the web", "searching") ->
            ProduceTaskAnimation.SearchingWeb
        anyWord(text, "browser", "playwright", "puppeteer", "webfetch", "fetch_url", "scrape", "http", "website", "webpage") ->
            ProduceTaskAnimation.BrowsingPage
        anyWord(text, "refactor", "typescript", "kotlin", "python", "function", "compile", "bug", "code", "git ") ->
            ProduceTaskAnimation.WritingCode
        anyWord(text, "calculate", "math", "equation", "formula", "budget", "tax", "mortgage", "sum") ->
            ProduceTaskAnimation.Calculating
        anyWord(text, "gdocs", "document", "essay", "memo", "summary", "article", "markdown", "notes") ->
            ProduceTaskAnimation.WritingDoc
        isTool && anyWord(text, "write", "edit", "patch", "artifact_upload", "save") ->
            ProduceTaskAnimation.SavingFiles
        isTool && anyWord(text, "read", "grep", "glob", "ls", "find", "cat", "vault") ->
            ProduceTaskAnimation.ReadingFiles
        anyWord(text, "upload", "save file", "vault") -> ProduceTaskAnimation.SavingFiles
        anyWord(text, "read file", "open file", "folder") -> ProduceTaskAnimation.ReadingFiles
        anyWord(text, "mcp", "integration", "connect ") -> ProduceTaskAnimation.ConnectingMcp
        anyWord(text, "search", "look up", "find out") -> ProduceTaskAnimation.SearchingWeb
        else -> null
    }
}

private fun anyWord(haystack: String, vararg needles: String): Boolean =
    needles.any { haystack.contains(it) }

internal fun computeProducePose(animation: ProduceTaskAnimation, phase: Float): ProducePose {
    if (animation == ProduceTaskAnimation.Idle) return ProducePose()
    val t = (phase % 1f + 1f) % 1f
    val rad = (t * 2f * PI).toFloat()
    val s1 = sin(rad)
    val c1 = cos(rad)
    val s2 = sin(rad * 2f)
    val fast = sin(rad * 4f)
    val naturalBlink = t in 0.47f..0.52f

    return when (animation) {
        ProduceTaskAnimation.Idle -> ProducePose()
        ProduceTaskAnimation.Thinking ->
            ProducePose(
                offsetY = -1.6f * abs(s1),
                rotation = 2.6f * s1,
                scaleX = 1f - 0.02f * s1,
                scaleY = 1f + 0.02f * s1,
                glanceX = 0.85f * s1,
                eyeOffsetY = -1.1f,
                blink = naturalBlink,
            )
        ProduceTaskAnimation.SearchingWeb ->
            ProducePose(
                offsetX = 1.8f * s1,
                offsetY = -1.2f * abs(c1),
                rotation = 3.5f * s1,
                glanceX = s1,
                eyeOffsetY = 0.4f * c1,
                blink = naturalBlink,
            )
        ProduceTaskAnimation.BrowsingPage ->
            ProducePose(
                offsetY = -1.0f * abs(s1),
                rotation = -1.8f + 1.5f * s1,
                glanceX = -0.8f + 1.6f * ((t * 2f) % 1f),
                eyeOffsetY = 0.9f,
                blink = naturalBlink,
            )
        ProduceTaskAnimation.ReadingEmail ->
            ProducePose(
                offsetY = -1.2f * abs(s1),
                rotation = -2f * s1,
                glanceX = s2 * 0.9f,
                eyeOffsetY = 1.1f,
                blink = naturalBlink,
            )
        ProduceTaskAnimation.WritingEmail ->
            ProducePose(
                offsetX = 0.9f * s2,
                offsetY = -1.8f * abs(s2),
                rotation = 2.4f * s2,
                scaleX = 1f + 0.025f * abs(s2),
                scaleY = 1f - 0.02f * abs(s2),
                glanceX = 0.65f + 0.35f * s2,
                eyeOffsetY = 0.8f,
            )
        ProduceTaskAnimation.CreatingImage ->
            ProducePose(
                offsetX = 1.6f * s1,
                offsetY = -2.2f * abs(s1),
                rotation = 4.2f * s1,
                scaleX = 1f - 0.03f * abs(s1),
                scaleY = 1f + 0.03f * abs(s1),
                glanceX = 0.8f * s1,
                eyeOffsetY = -0.5f * c1,
            )
        ProduceTaskAnimation.CreatingVideo ->
            ProducePose(
                offsetY = if (t < 0.18f) -3.2f * sin((t / 0.18f * PI).toFloat()) else -1.1f * abs(s1),
                rotation = if (t < 0.18f) -4f else 2f * s1,
                scaleX = if (t in 0.16f..0.24f) 1.05f else 1f,
                scaleY = if (t in 0.16f..0.24f) 0.95f else 1f,
                glanceX = 0.7f * c1,
            )
        ProduceTaskAnimation.MakingPdf ->
            ProducePose(
                offsetY = -2.4f * abs(s1),
                scaleX = 1f + 0.04f * maxOf(0f, -c1),
                scaleY = 1f - 0.04f * maxOf(0f, -c1),
                rotation = 1.8f * s1,
                glanceX = 0.55f,
                eyeOffsetY = 0.8f,
            )
        ProduceTaskAnimation.WritingDoc ->
            ProducePose(
                offsetY = -1.4f * abs(s2),
                rotation = 2.2f * s1,
                glanceX = -0.7f + 1.4f * ((t * 3f) % 1f),
                eyeOffsetY = 1.0f,
            )
        ProduceTaskAnimation.AnalyzingData ->
            ProducePose(
                offsetY = -1.5f * abs(s1),
                rotation = 1.8f * c1,
                glanceX = 0.8f * s1,
                eyeOffsetY = -0.8f * abs(s2),
                blink = naturalBlink,
            )
        ProduceTaskAnimation.WritingCode ->
            ProducePose(
                offsetY = -1.6f * abs(fast),
                scaleX = 1f + 0.03f * abs(fast),
                scaleY = 1f - 0.025f * abs(fast),
                rotation = 1.6f * s2,
                glanceX = 0.75f * s2,
                eyeOffsetY = 0.5f,
            )
        ProduceTaskAnimation.RunningTerminal ->
            ProducePose(
                offsetX = 0.7f * fast,
                offsetY = -1.2f * abs(s2),
                glanceX = 0.7f,
                eyeOffsetY = 0.6f,
                blink = naturalBlink,
            )
        ProduceTaskAnimation.ReadingFiles ->
            ProducePose(
                offsetY = -1.3f * abs(s1),
                rotation = -2.5f + 2f * s1,
                glanceX = s2 * 0.8f,
                eyeOffsetY = 1.1f,
            )
        ProduceTaskAnimation.SavingFiles ->
            ProducePose(
                offsetY = 1.6f * maxOf(0f, s1) - 2.0f * maxOf(0f, -s1),
                scaleX = 1f + 0.035f * maxOf(0f, s1),
                scaleY = 1f - 0.035f * maxOf(0f, s1),
                glanceX = 0.5f,
                eyeOffsetY = 1.0f * s1,
            )
        ProduceTaskAnimation.CalendarSchedule ->
            ProducePose(
                offsetY = -1.5f * abs(s1),
                rotation = 2.5f * s1,
                glanceX = 0.7f * c1,
                eyeOffsetY = -0.3f,
                blink = naturalBlink,
            )
        ProduceTaskAnimation.SettingReminder ->
            ProducePose(
                offsetY = -2.2f * abs(s2),
                rotation = 4.5f * fast * 0.55f,
                glanceX = 0.6f * s2,
                eyeOffsetY = -0.8f,
            )
        ProduceTaskAnimation.ListeningVoice ->
            ProducePose(
                offsetX = -1.6f,
                offsetY = -1.0f * abs(s1),
                rotation = -4.2f + 1.4f * s1,
                scaleX = 1f - 0.02f * s1,
                scaleY = 1f + 0.02f * s1,
                glanceX = -0.8f,
                blink = naturalBlink,
            )
        ProduceTaskAnimation.SpeakingVoice ->
            ProducePose(
                offsetY = -2.0f * abs(s2),
                scaleX = 1f - 0.035f * abs(s2),
                scaleY = 1f + 0.045f * abs(s2),
                rotation = 2.0f * s1,
                glanceX = 0.4f * s1,
            )
        ProduceTaskAnimation.Remembering ->
            ProducePose(
                offsetY = -2.6f * abs(s1),
                scaleX = 1f - 0.025f * abs(s1),
                scaleY = 1f + 0.035f * abs(s1),
                glanceX = 0.2f * s1,
                eyeOffsetY = -1.4f,
            )
        ProduceTaskAnimation.DelegatingMinion ->
            ProducePose(
                offsetX = 1.5f * s1,
                offsetY = -1.8f * abs(s2),
                rotation = 3.0f * s1,
                glanceX = 0.9f,
            )
        ProduceTaskAnimation.ConnectingMcp ->
            ProducePose(
                offsetX = 1.2f * s2,
                offsetY = -1.4f * abs(s1),
                scaleX = 1f + 0.03f * maxOf(0f, c1),
                scaleY = 1f - 0.02f * maxOf(0f, c1),
                glanceX = 0.7f * s1,
            )
        ProduceTaskAnimation.BuildingExtension ->
            ProducePose(
                offsetY = -2.0f * abs(s2),
                rotation = 3.2f * s2,
                scaleX = 1f + 0.03f * abs(s2),
                scaleY = 1f - 0.025f * abs(s2),
                glanceX = 0.8f,
            )
        ProduceTaskAnimation.CheckingWeather ->
            ProducePose(
                offsetY = -1.4f * abs(s1),
                rotation = -2.2f * s1,
                glanceX = 0.5f,
                eyeOffsetY = -1.5f,
                blink = naturalBlink,
            )
        ProduceTaskAnimation.ShoppingPrices ->
            ProducePose(
                offsetX = 1.2f * s1,
                offsetY = -1.8f * abs(s1),
                rotation = 3.0f * s1,
                glanceX = 0.75f * s1,
                eyeOffsetY = 0.4f,
            )
        ProduceTaskAnimation.MapsNavigation ->
            ProducePose(
                offsetX = 1.6f * c1,
                offsetY = -2.0f * abs(s2),
                rotation = 2.8f * c1,
                glanceX = 0.95f * c1,
            )
        ProduceTaskAnimation.Calculating ->
            ProducePose(
                offsetY = -1.3f * abs(s2),
                rotation = 2.0f * s1,
                glanceX = 0.8f * fast * 0.6f,
                eyeOffsetY = -1.0f,
            )
        ProduceTaskAnimation.WaitingApproval ->
            ProducePose(
                offsetY = -1.8f * abs(s1),
                rotation = -2.4f * s1,
                glanceX = 0.3f * s1,
                eyeOffsetY = -0.6f,
                blink = naturalBlink,
            )
        ProduceTaskAnimation.CelebratingDone -> {
            val bounce = abs(sin(rad * 2f))
            ProducePose(
                offsetY = -5.2f * bounce,
                rotation = 6.0f * s1,
                scaleX = 1f + 0.06f * (1f - bounce) - 0.04f * bounce,
                scaleY = 1f - 0.05f * (1f - bounce) + 0.06f * bounce,
                glanceX = 0f,
                eyeOffsetY = -0.6f,
            )
        }
    }
}

internal fun DrawScope.drawProduceTaskOverlay(
    animation: ProduceTaskAnimation,
    phase: Float,
    bounds: Rect,
    accent: Color = BaseApricot,
) {
    if (animation == ProduceTaskAnimation.Idle) return
    val t = (phase % 1f + 1f) % 1f
    val rad = (t * 2f * PI).toFloat()
    val s1 = sin(rad)
    val c1 = cos(rad)
    val s2 = sin(rad * 2f)

    val cream = Color(0xFFF6F1E7)
    val charcoal = Color(0xFF1A1A19)
    val sage = Color(0xFFA8C69F)
    val coral = Color(0xFFE56B55)
    val sky = Color(0xFF7EB6DF)
    val gold = Color(0xFFF2C56B)

    // Anchor badge spots relative to actual shape bounds while clamping safely inside 100x100.
    val badgeX = (bounds.right - 6f).coerceIn(66f, 84f)
    val badgeY = (bounds.bottom - 12f).coerceIn(62f, 82f)
    val crownX = (bounds.right - 10f).coerceIn(62f, 82f)
    val crownY = (bounds.top + 8f).coerceIn(14f, 32f)

    when (animation) {
        ProduceTaskAnimation.Idle -> Unit

        ProduceTaskAnimation.Thinking -> {
            for (i in 0..2) {
                val p = (t + i * 0.31f) % 1f
                val r = 2.0f + i * 1.4f
                val bx = (crownX - 4f + i * 5.2f + sin(p * 2f * PI.toFloat()) * 1.5f).coerceIn(10f, 92f)
                val by = (crownY + 6f - i * 5.5f - p * 4f).coerceIn(6f, 88f)
                val alpha = (0.45f + 0.5f * sin(p * PI.toFloat())).coerceIn(0.25f, 0.95f)
                drawCircle(charcoal.copy(alpha = 0.45f * alpha), r + 1.1f, Offset(bx, by))
                drawCircle(cream.copy(alpha = alpha), r, Offset(bx, by))
            }
        }

        ProduceTaskAnimation.SearchingWeb -> {
            val cx = (badgeX - 4f + 5f * s1).coerceIn(58f, 85f)
            val cy = (badgeY - 6f + 3f * c1).coerceIn(52f, 80f)
            drawCircle(charcoal.copy(alpha = 0.82f), 8.2f, Offset(cx, cy))
            drawCircle(sky.copy(alpha = 0.38f), 6.2f, Offset(cx, cy))
            drawCircle(cream, 6.8f, Offset(cx, cy), style = Stroke(2.4f))
            drawLine(cream, Offset(cx - 2.5f, cy - 2.5f), Offset(cx - 0.5f, cy - 3.8f), 1.6f, StrokeCap.Round)
            drawLine(accent, Offset(cx + 5.2f, cy + 5.2f), Offset(cx + 10.5f, cy + 10.5f), 3.4f, StrokeCap.Round)
        }

        ProduceTaskAnimation.BrowsingPage -> {
            val left = (badgeX - 11f).coerceIn(56f, 72f)
            val top = (badgeY - 11f + 1.2f * s1).coerceIn(50f, 68f)
            drawRoundRect(charcoal, Offset(left - 1f, top - 1f), Size(22f, 20f), CornerRadius(4f))
            drawRoundRect(cream, Offset(left, top), Size(20f, 18f), CornerRadius(3.5f))
            drawRoundRect(sky, Offset(left, top), Size(20f, 5f), CornerRadius(3.5f))
            val scrollShift = (t * 4f) % 4f
            for (row in 0..2) {
                val ly = top + 7.5f + row * 3.4f - scrollShift * 0.55f
                if (ly in (top + 6f)..(top + 16f)) {
                    drawLine(
                        charcoal.copy(alpha = 0.65f),
                        Offset(left + 2.8f, ly),
                        Offset(left + (if (row == 2) 12f else 17f), ly),
                        1.6f,
                        StrokeCap.Round,
                    )
                }
            }
        }

        ProduceTaskAnimation.ReadingEmail -> {
            val left = (badgeX - 11f).coerceIn(56f, 73f)
            val top = (badgeY - 8f + 1.4f * s1).coerceIn(54f, 72f)
            val sheetLift = 3.5f + 2.2f * abs(s1)
            drawRoundRect(cream, Offset(left + 2.5f, top - sheetLift), Size(15f, 11f), CornerRadius(2f))
            drawLine(
                charcoal.copy(alpha = 0.55f),
                Offset(left + 5f, top - sheetLift + 3.5f),
                Offset(left + 14.5f, top - sheetLift + 3.5f),
                1.4f,
                StrokeCap.Round,
            )
            drawRoundRect(accent, Offset(left, top), Size(20f, 13.5f), CornerRadius(3f))
            val flap =
                Path().apply {
                    moveTo(left + 1f, top + 1f)
                    lineTo(left + 10f, top + 7.8f)
                    lineTo(left + 19f, top + 1f)
                }
            drawPath(flap, charcoal.copy(alpha = 0.55f), style = Stroke(1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round))
        }

        ProduceTaskAnimation.WritingEmail -> {
            val slide = if (t > 0.78f) (t - 0.78f) / 0.22f * 8f else 0f
            val left = (badgeX - 12f + slide).coerceIn(54f, 76f)
            val top = (badgeY - 9f - slide * 0.4f).coerceIn(50f, 72f)
            drawRoundRect(cream, Offset(left, top), Size(20f, 14f), CornerRadius(3f))
            val env =
                Path().apply {
                    moveTo(left + 1.5f, top + 2f)
                    lineTo(left + 10f, top + 8f)
                    lineTo(left + 18.5f, top + 2f)
                }
            drawPath(env, accent, style = Stroke(1.9f, cap = StrokeCap.Round, join = StrokeJoin.Round))
            // Animated pen nib scribbling above the envelope
            val px = left + 6f + 8f * ((t * 2f) % 1f)
            val py = top + 4f + 1.2f * s2
            drawLine(coral, Offset(px, py), Offset(px + 5.5f, py - 6.5f), 2.8f, StrokeCap.Round)
            drawCircle(charcoal, 1.1f, Offset(px, py))
        }

        ProduceTaskAnimation.CreatingImage -> {
            val cx = (badgeX - 2f).coerceIn(60f, 82f)
            val cy = (badgeY - 6f).coerceIn(52f, 78f)
            val colors = listOf(coral, gold, sage, sky)
            for (i in colors.indices) {
                val ang = rad + i * 1.45f
                drawCircle(
                    colors[i],
                    2.6f,
                    Offset((cx - 6f + cos(ang) * 7f).coerceIn(8f, 94f), (cy - 2f + sin(ang) * 6f).coerceIn(8f, 94f)),
                )
            }
            val tipX = cx - 4f + 5f * s1
            val tipY = cy + 2f - 4f * c1
            drawLine(Color(0xFF8C6245), Offset(tipX + 8f, tipY - 8f), Offset(tipX + 1.5f, tipY - 1.5f), 3.0f, StrokeCap.Round)
            drawCircle(accent, 2.8f, Offset(tipX, tipY))
        }

        ProduceTaskAnimation.CreatingVideo -> {
            val left = (badgeX - 11f).coerceIn(56f, 73f)
            val top = (badgeY - 9f).coerceIn(54f, 72f)
            drawRoundRect(charcoal, Offset(left, top + 4f), Size(20f, 13f), CornerRadius(2.8f))
            val play =
                Path().apply {
                    moveTo(left + 7.5f, top + 7.2f)
                    lineTo(left + 14.2f, top + 10.5f)
                    lineTo(left + 7.5f, top + 13.8f)
                    close()
                }
            drawPath(play, accent)
            val clapAngle = if (t < 0.22f) -22f * sin((t / 0.22f * PI).toFloat()) else -4f
            rotate(clapAngle, pivot = Offset(left + 1f, top + 4f)) {
                drawRoundRect(cream, Offset(left, top), Size(20f, 4.2f), CornerRadius(1.5f))
                for (k in 0..2) {
                    drawLine(
                        charcoal,
                        Offset(left + 3.5f + k * 6f, top + 0.5f),
                        Offset(left + 5.5f + k * 6f, top + 3.8f),
                        1.8f,
                    )
                }
            }
        }

        ProduceTaskAnimation.MakingPdf -> {
            val left = (badgeX - 10f).coerceIn(57f, 75f)
            val top = (badgeY - 12f + 1.2f * s1).coerceIn(48f, 68f)
            drawRoundRect(charcoal.copy(alpha = 0.5f), Offset(left - 1f, top + 1f), Size(18f, 22f), CornerRadius(3f))
            drawRoundRect(cream, Offset(left, top), Size(17f, 21f), CornerRadius(2.8f))
            drawRoundRect(coral, Offset(left - 1.5f, top + 9f), Size(18f, 6.5f), CornerRadius(2f))
            for (k in 0..2) {
                drawCircle(cream, 1.1f, Offset(left + 3.5f + k * 4.2f, top + 12.2f))
            }
            drawLine(charcoal.copy(alpha = 0.45f), Offset(left + 3f, top + 4.5f), Offset(left + 13f, top + 4.5f), 1.5f, StrokeCap.Round)
        }

        ProduceTaskAnimation.WritingDoc -> {
            val left = (badgeX - 10f).coerceIn(57f, 75f)
            val top = (badgeY - 12f).coerceIn(48f, 68f)
            drawRoundRect(cream, Offset(left, top), Size(17f, 21f), CornerRadius(2.8f))
            for (r in 0..3) {
                val progress = ((t * 4f - r).coerceIn(0.2f, 1f))
                drawLine(
                    charcoal.copy(alpha = 0.65f),
                    Offset(left + 3f, top + 4.5f + r * 4f),
                    Offset(left + 3f + 11f * progress, top + 4.5f + r * 4f),
                    1.5f,
                    StrokeCap.Round,
                )
            }
            val row = ((t * 4f).toInt()).coerceIn(0, 3)
            val px = left + 3f + 11f * ((t * 4f) % 1f)
            val py = top + 4.5f + row * 4f
            drawLine(gold, Offset(px, py), Offset(px + 5f, py - 6f), 2.6f, StrokeCap.Round)
        }

        ProduceTaskAnimation.AnalyzingData -> {
            val left = (badgeX - 11f).coerceIn(56f, 73f)
            val bottom = (badgeY + 9f).coerceIn(68f, 90f)
            drawRoundRect(charcoal.copy(alpha = 0.85f), Offset(left - 2f, bottom - 19f), Size(22f, 20f), CornerRadius(3.5f))
            val heights = listOf(6f + 5f * abs(s1), 10f + 5f * abs(c1), 8f + 6f * abs(s2))
            val barColors = listOf(sky, sage, accent)
            for (i in 0..2) {
                val h = heights[i]
                drawRoundRect(
                    barColors[i],
                    Offset(left + 1.5f + i * 6.2f, bottom - 2f - h),
                    Size(4.2f, h),
                    CornerRadius(1.4f),
                )
            }
        }

        ProduceTaskAnimation.WritingCode -> {
            val cx = (badgeX - 2f).coerceIn(60f, 83f)
            val cy = (badgeY - 4f + 1.5f * s2).coerceIn(52f, 80f)
            drawRoundRect(charcoal.copy(alpha = 0.88f), Offset(cx - 11f, cy - 8f), Size(22f, 16f), CornerRadius(4f))
            val leftBracket =
                Path().apply {
                    moveTo(cx - 3.5f, cy - 4f)
                    lineTo(cx - 7.5f, cy)
                    lineTo(cx - 3.5f, cy + 4f)
                }
            val rightBracket =
                Path().apply {
                    moveTo(cx + 3.5f, cy - 4f)
                    lineTo(cx + 7.5f, cy)
                    lineTo(cx + 3.5f, cy + 4f)
                }
            drawPath(leftBracket, sage, style = Stroke(2.0f, cap = StrokeCap.Round, join = StrokeJoin.Round))
            drawPath(rightBracket, sage, style = Stroke(2.0f, cap = StrokeCap.Round, join = StrokeJoin.Round))
            drawLine(accent, Offset(cx + 1.4f, cy - 4.5f), Offset(cx - 1.4f, cy + 4.5f), 1.8f, StrokeCap.Round)
        }

        ProduceTaskAnimation.RunningTerminal -> {
            val left = (badgeX - 12f).coerceIn(55f, 73f)
            val top = (badgeY - 10f).coerceIn(52f, 72f)
            drawRoundRect(charcoal, Offset(left, top), Size(21f, 16f), CornerRadius(3.8f))
            drawRoundRect(sage.copy(alpha = 0.55f), Offset(left, top), Size(21f, 16f), CornerRadius(3.8f), style = Stroke(1.3f))
            val prompt =
                Path().apply {
                    moveTo(left + 4f, top + 5f)
                    lineTo(left + 8.5f, top + 8f)
                    lineTo(left + 4f, top + 11f)
                }
            drawPath(prompt, sage, style = Stroke(2.0f, cap = StrokeCap.Round, join = StrokeJoin.Round))
            if (t < 0.55f) {
                drawLine(accent, Offset(left + 11f, top + 11f), Offset(left + 16.5f, top + 11f), 2.2f, StrokeCap.Round)
            }
        }

        ProduceTaskAnimation.ReadingFiles -> {
            val left = (badgeX - 11f).coerceIn(56f, 73f)
            val top = (badgeY - 8f).coerceIn(54f, 73f)
            val lift = 3f + 3f * abs(s1)
            drawRoundRect(cream, Offset(left + 3f, top - lift), Size(14f, 11f), CornerRadius(2f))
            drawRoundRect(gold, Offset(left, top - 2f), Size(8f, 4f), CornerRadius(1.5f))
            drawRoundRect(gold, Offset(left, top), Size(20f, 13f), CornerRadius(3f))
        }

        ProduceTaskAnimation.SavingFiles -> {
            val left = (badgeX - 11f).coerceIn(56f, 73f)
            val top = (badgeY - 6f).coerceIn(56f, 75f)
            drawRoundRect(gold, Offset(left, top - 2f), Size(8f, 4f), CornerRadius(1.5f))
            drawRoundRect(gold, Offset(left, top), Size(20f, 13f), CornerRadius(3f))
            val dropY = top - 8f + 6.5f * t
            drawLine(sage, Offset(left + 10f, dropY - 5f), Offset(left + 10f, dropY + 2f), 2.6f, StrokeCap.Round)
            drawLine(sage, Offset(left + 6.8f, dropY - 1f), Offset(left + 10f, dropY + 2.4f), 2.4f, StrokeCap.Round)
            drawLine(sage, Offset(left + 13.2f, dropY - 1f), Offset(left + 10f, dropY + 2.4f), 2.4f, StrokeCap.Round)
        }

        ProduceTaskAnimation.CalendarSchedule -> {
            val left = (badgeX - 10f).coerceIn(56f, 74f)
            val top = (badgeY - 11f + 1.2f * s1).coerceIn(50f, 69f)
            drawRoundRect(cream, Offset(left, top), Size(19f, 19f), CornerRadius(3.2f))
            drawRoundRect(coral, Offset(left, top), Size(19f, 5.5f), CornerRadius(3.2f))
            val activeCell = ((t * 6f).toInt()) % 6
            for (i in 0..5) {
                val gx = left + 3f + (i % 3) * 5f
                val gy = top + 8f + (i / 3) * 5f
                drawRoundRect(
                    if (i == activeCell) accent else charcoal.copy(alpha = 0.35f),
                    Offset(gx, gy),
                    Size(3.2f, 3.2f),
                    CornerRadius(0.8f),
                )
            }
        }

        ProduceTaskAnimation.SettingReminder -> {
            val cx = crownX.coerceIn(60f, 84f)
            val cy = (crownY + 4f).coerceIn(16f, 36f)
            rotate(16f * sin(rad * 3f), pivot = Offset(cx, cy - 6f)) {
                val bell =
                    Path().apply {
                        moveTo(cx - 6.5f, cy + 4f)
                        quadraticTo(cx - 6f, cy - 5f, cx, cy - 5.5f)
                        quadraticTo(cx + 6f, cy - 5f, cx + 6.5f, cy + 4f)
                        close()
                    }
                drawPath(bell, gold)
                drawCircle(coral, 2.0f, Offset(cx, cy + 5.8f))
            }
            val waveAlpha = (0.35f + 0.55f * abs(s2)).coerceIn(0.2f, 0.9f)
            drawArc(
                accent.copy(alpha = waveAlpha),
                -45f,
                90f,
                false,
                Offset(cx + 3f, cy - 6f),
                Size(10f, 10f),
                style = Stroke(1.8f, cap = StrokeCap.Round),
            )
        }

        ProduceTaskAnimation.ListeningVoice -> {
            val baseX = (bounds.left - 2f).coerceIn(10f, 26f)
            val baseY = bounds.center.y.coerceIn(36f, 64f)
            for (i in 0..2) {
                val p = (t + i * 0.28f) % 1f
                val r = 5f + (1f - p) * 10f
                val a = (0.25f + 0.65f * sin(p * PI.toFloat())).coerceIn(0.15f, 0.9f)
                drawArc(
                    sage.copy(alpha = a),
                    -48f,
                    96f,
                    false,
                    Offset((baseX - r).coerceAtLeast(3f), baseY - r),
                    Size(r * 2f, r * 2f),
                    style = Stroke(2.2f, cap = StrokeCap.Round),
                )
            }
        }

        ProduceTaskAnimation.SpeakingVoice -> {
            val startX = (badgeX - 8f).coerceIn(60f, 76f)
            val midY = (badgeY - 2f).coerceIn(50f, 76f)
            for (i in 0..3) {
                val barH = 4f + 9f * abs(sin(rad * 2f + i * 0.85f))
                drawLine(
                    if (i % 2 == 0) accent else sage,
                    Offset(startX + i * 4.2f, midY - barH * 0.5f),
                    Offset(startX + i * 4.2f, midY + barH * 0.5f),
                    2.6f,
                    StrokeCap.Round,
                )
            }
        }

        ProduceTaskAnimation.Remembering -> {
            val cx = crownX.coerceIn(58f, 82f)
            val cy = (crownY + 1f - 1.5f * abs(s1)).coerceIn(14f, 32f)
            val glow = 0.45f + 0.45f * abs(s1)
            drawCircle(gold.copy(alpha = 0.28f * glow), 10f, Offset(cx, cy))
            drawCircle(gold, 5.5f, Offset(cx, cy))
            drawRoundRect(cream, Offset(cx - 2.3f, cy + 4.8f), Size(4.6f, 3.2f), CornerRadius(1f))
            for (k in 0..4) {
                val ang = (-150f + k * 35f) * (PI / 180.0).toFloat()
                drawLine(
                    gold.copy(alpha = glow),
                    Offset(cx + cos(ang) * 7.4f, cy + sin(ang) * 7.4f),
                    Offset(cx + cos(ang) * 10.2f, cy + sin(ang) * 10.2f),
                    1.7f,
                    StrokeCap.Round,
                )
            }
        }

        ProduceTaskAnimation.DelegatingMinion -> {
            val cx = (badgeX - 1f).coerceIn(62f, 82f)
            val cy = (badgeY - 3f + 2f * s1).coerceIn(54f, 78f)
            drawCircle(sage, 6.8f, Offset(cx, cy))
            drawCircle(charcoal, 1.2f, Offset(cx - 2.1f, cy - 0.8f))
            drawCircle(charcoal, 1.2f, Offset(cx + 2.1f, cy - 0.8f))
            val pulse = 7.5f + 5f * t
            drawCircle(
                accent.copy(alpha = (1f - t) * 0.85f),
                pulse,
                Offset(cx, cy),
                style = Stroke(1.8f),
            )
        }

        ProduceTaskAnimation.ConnectingMcp -> {
            val cx = (badgeX - 2f).coerceIn(60f, 82f)
            val cy = (badgeY - 3f).coerceIn(54f, 78f)
            val gap = 1.8f * (1f - abs(s1))
            drawCircle(sky, 4.6f, Offset(cx - 4.5f - gap, cy), style = Stroke(2.3f))
            drawCircle(accent, 4.6f, Offset(cx + 4.5f + gap, cy), style = Stroke(2.3f))
            if (gap < 0.7f) {
                drawCircle(gold, 2.2f, Offset(cx, cy - 6.5f))
            }
        }

        ProduceTaskAnimation.BuildingExtension -> {
            val cx = (badgeX - 2f).coerceIn(60f, 82f)
            val cy = (badgeY - 3f).coerceIn(54f, 78f)
            rotate(t * 360f, pivot = Offset(cx, cy)) {
                for (tooth in 0..5) {
                    val ang = (tooth * 60.0 * PI / 180.0).toFloat()
                    drawLine(
                        accent,
                        Offset(cx + cos(ang) * 4.5f, cy + sin(ang) * 4.5f),
                        Offset(cx + cos(ang) * 8.4f, cy + sin(ang) * 8.4f),
                        3.2f,
                        StrokeCap.Round,
                    )
                }
                drawCircle(accent, 6.4f, Offset(cx, cy))
                drawCircle(charcoal, 2.8f, Offset(cx, cy))
            }
        }

        ProduceTaskAnimation.CheckingWeather -> {
            val cx = crownX.coerceIn(58f, 80f)
            val cy = (crownY + 3f).coerceIn(16f, 34f)
            drawCircle(gold, 5.5f, Offset(cx - 3f, cy - 2f))
            val drift = 2.2f * s1
            drawRoundRect(cream, Offset(cx - 7f + drift, cy + 0.5f), Size(15f, 6.5f), CornerRadius(3.2f))
            drawCircle(cream, 4.2f, Offset(cx - 2f + drift, cy - 0.5f))
            drawCircle(cream, 3.5f, Offset(cx + 3f + drift, cy + 0.4f))
        }

        ProduceTaskAnimation.ShoppingPrices -> {
            val cx = (badgeX - 2f).coerceIn(60f, 82f)
            val cy = (badgeY - 5f).coerceIn(52f, 76f)
            rotate(12f * s1, pivot = Offset(cx, cy - 7f)) {
                drawRoundRect(accent, Offset(cx - 6.5f, cy - 6f), Size(13f, 16f), CornerRadius(3f))
                drawCircle(charcoal, 1.7f, Offset(cx, cy - 2.5f))
                drawLine(cream, Offset(cx - 3.2f, cy + 3f), Offset(cx + 3.2f, cy + 3f), 1.7f, StrokeCap.Round)
                drawLine(cream, Offset(cx - 2.2f, cy + 6.2f), Offset(cx + 2.2f, cy + 6.2f), 1.7f, StrokeCap.Round)
            }
        }

        ProduceTaskAnimation.MapsNavigation -> {
            val cx = (badgeX - 2f).coerceIn(60f, 82f)
            val cy = (badgeY - 3f - 3.5f * abs(s2)).coerceIn(50f, 78f)
            drawCircle(accent.copy(alpha = 0.4f), 5.5f + 2.5f * t, Offset(cx, badgeY + 5f), style = Stroke(1.5f))
            val pin =
                Path().apply {
                    moveTo(cx, cy + 8.5f)
                    quadraticTo(cx - 7.5f, cy + 1f, cx - 6.5f, cy - 2.5f)
                    quadraticTo(cx - 6f, cy - 9f, cx, cy - 9f)
                    quadraticTo(cx + 6f, cy - 9f, cx + 6.5f, cy - 2.5f)
                    quadraticTo(cx + 7.5f, cy + 1f, cx, cy + 8.5f)
                    close()
                }
            drawPath(pin, coral)
            drawCircle(cream, 2.6f, Offset(cx, cy - 3f))
        }

        ProduceTaskAnimation.Calculating -> {
            val cx = crownX.coerceIn(58f, 82f)
            val cy = (crownY + 6f).coerceIn(18f, 38f)
            // Plus sign
            val py = cy + 2f * s1
            drawLine(sage, Offset(cx - 8f, py), Offset(cx - 2f, py), 2.1f, StrokeCap.Round)
            drawLine(sage, Offset(cx - 5f, py - 3f), Offset(cx - 5f, py + 3f), 2.1f, StrokeCap.Round)
            // Equals sign
            val ey = cy + 5f - 2f * s1
            drawLine(accent, Offset(cx + 2f, ey - 1.6f), Offset(cx + 8f, ey - 1.6f), 2.1f, StrokeCap.Round)
            drawLine(accent, Offset(cx + 2f, ey + 1.6f), Offset(cx + 8f, ey + 1.6f), 2.1f, StrokeCap.Round)
        }

        ProduceTaskAnimation.WaitingApproval -> {
            val cx = crownX.coerceIn(58f, 82f)
            val cy = (crownY + 4f - 2.2f * abs(s1)).coerceIn(15f, 36f)
            drawCircle(charcoal, 8.8f, Offset(cx, cy))
            drawCircle(accent, 7.6f, Offset(cx, cy))
            drawLine(charcoal, Offset(cx, cy - 3.6f), Offset(cx, cy + 0.8f), 2.5f, StrokeCap.Round)
            drawCircle(charcoal, 1.35f, Offset(cx, cy + 4.0f))
        }

        ProduceTaskAnimation.CelebratingDone -> {
            val palette = listOf(gold, sage, coral, sky, accent)
            val center = bounds.center
            for (i in 0..7) {
                val ang = (i * 45.0 * PI / 180.0 + rad * 0.5).toFloat()
                val dist = 28f + 12f * ((t + i * 0.11f) % 1f)
                val px = (center.x + cos(ang) * dist).coerceIn(6f, 94f)
                val py = (center.y - 6f + sin(ang) * dist * 0.85f).coerceIn(6f, 94f)
                val c = palette[i % palette.size]
                if (i % 2 == 0) {
                    drawLine(c, Offset(px - 2.4f, py), Offset(px + 2.4f, py), 1.9f, StrokeCap.Round)
                    drawLine(c, Offset(px, py - 2.4f), Offset(px, py + 2.4f), 1.9f, StrokeCap.Round)
                } else {
                    drawCircle(c, 2.2f, Offset(px, py))
                }
            }
        }
    }
}
