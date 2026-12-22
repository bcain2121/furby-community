package app.furby.android

/**
 * Ordinary profile/settings page entry delegates to existing controller instances. The view model
 * retains navigation, binding, installation authority and all chat/task recovery fences.
 */
internal class ProfilePageDispatch(
    private val peers: PeerPolicyController,
    private val intelligence: ModelPolicyController,
    private val devices: DeviceController,
    private val service: ServiceController,
    private val browserStorage: BrowserStorageController,
    private val channels: ChannelController,
    private val providers: ProviderController,
    private val environment: EnvironmentController,
    private val integrations: IntegrationController,
    private val connections: ConnectionController,
    private val gmail: GmailController,
) {
    fun enterFresh(page: AppPage, features: Set<String>, profile: Agent?) {
        when (page) {
            AppPage.Models ->
                if ("model-policy-v1" in features) profile?.let { intelligence.enter(it) }
            AppPage.Peers -> profile?.let { peers.enter(it.id) }
            AppPage.Devices -> if ("devices-v2" in features) devices.enter()
            AppPage.Service -> if ("service-admin-v1" in features) service.enter()
            AppPage.BrowserStorage -> if ("browser-storage-v1" in features) browserStorage.enter()
            AppPage.Channels -> channels.enter()
            AppPage.Providers -> if ("providers-v1" in features) providers.enter()
            AppPage.Environment ->
                if ("environment-v1" in features) profile?.let { environment.enter(it.id) }
            AppPage.Integrations -> if ("integration-catalog-v1" in features) integrations.enter()
            AppPage.Connections -> if ("connections-v1" in features) connections.enter()
            AppPage.Gmail -> if ("gmail-auth-v1" in features) gmail.enter()
            else -> Unit
        }
    }

    fun resumeAfterReconnect(page: AppPage, features: Set<String>, profile: Agent?) {
        when (page) {
            AppPage.Models ->
                if ("model-policy-v1" in features)
                    profile?.let { intelligence.enter(it, intelligence.kind) }
            AppPage.Peers -> profile?.let { peers.enter(it.id) }
            AppPage.Devices -> if ("devices-v2" in features) devices.enter()
            AppPage.Service -> if ("service-admin-v1" in features) service.enter()
            AppPage.BrowserStorage -> if ("browser-storage-v1" in features) browserStorage.enter()
            AppPage.Channels -> channels.enter()
            AppPage.Providers -> if ("providers-v1" in features) providers.enter()
            AppPage.Environment ->
                if ("environment-v1" in features) profile?.let { environment.enter(it.id) }
            AppPage.Integrations -> if ("integration-catalog-v1" in features) integrations.enter()
            AppPage.Connections -> if ("connections-v1" in features) connections.enter()
            AppPage.Gmail -> if ("gmail-auth-v1" in features) gmail.enter()
            else -> Unit
        }
    }

    fun restoreAfterBack(page: AppPage, features: Set<String>) {
        when (page) {
            AppPage.Models -> if ("model-policy-v1" in features) intelligence.refresh()
            AppPage.Service -> if ("service-admin-v1" in features) service.enter()
            AppPage.BrowserStorage -> if ("browser-storage-v1" in features) browserStorage.enter()
            AppPage.Channels -> channels.enter()
            else -> Unit
        }
    }

    fun consumeBack(page: AppPage): Boolean =
        when (page) {
            AppPage.Peers -> peers.back()
            AppPage.Models -> intelligence.back()
            AppPage.Devices -> devices.back()
            AppPage.Service -> service.back()
            AppPage.BrowserStorage -> browserStorage.back()
            AppPage.Channels -> channels.back()
            AppPage.Providers -> providers.back()
            AppPage.Environment -> environment.back()
            AppPage.Integrations ->
                if (integrations.tab == "MCP") connections.back() else integrations.back()
            AppPage.Connections -> connections.back()
            AppPage.Gmail -> gmail.back()
            else -> false
        }
}
