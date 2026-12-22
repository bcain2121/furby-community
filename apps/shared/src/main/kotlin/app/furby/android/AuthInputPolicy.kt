package app.furby.android

/** Authorization controls never become an ordinary chat draft or pending message. */
internal fun protectedAuthInput(text: String): Boolean =
    Regex("^[!/]mcp(?:@[^\\s]+)?\\s+auth(?:\\s|$)", RegexOption.IGNORE_CASE)
        .containsMatchIn(text) ||
        Regex(
                "https?://(?:localhost|127\\.0\\.0\\.1|\\[::1\\])(?::\\d+)?/\\S*[?&](?:code|state|error)=",
                RegexOption.IGNORE_CASE,
            )
            .containsMatchIn(text) ||
        Regex(
                "https?://\\S*[?#&](?:code|access_token|id_token|refresh_token|code_challenge|device_code|user_code)=",
                RegexOption.IGNORE_CASE,
            )
            .containsMatchIn(text)
