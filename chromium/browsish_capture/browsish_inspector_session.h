#ifndef CHROME_BROWSER_BROWSISH_BROWSISH_INSPECTOR_SESSION_H_
#define CHROME_BROWSER_BROWSISH_BROWSISH_INSPECTOR_SESSION_H_

#include <memory>
#include <string_view>

#include "base/containers/span.h"
#include "base/functional/callback.h"
#include "base/memory/scoped_refptr.h"
#include "content/public/browser/devtools_agent_host_client.h"

namespace content {
class DevToolsAgentHost;
}

namespace browsish {

// A DevTools session on a tab for a client of the embedded server: an agent on its CDP
// endpoint, or the DevTools frontend. It has its own protocol state, apart from the trusted
// session that streams the tab, and the same rights as a --remote-debugging-port client. In
// particular it may not inspect password managers (browsish_vault_extensions.h), and
// Chromium closes it when the tab navigates to one.
class InspectorSession final : public content::DevToolsAgentHostClient {
 public:
  using MessageCallback = base::RepeatingCallback<void(std::string_view json)>;

  // Returns null if the tab may not be inspected. `on_closed` runs when Chromium ends the
  // session, and may delete it.
  static std::unique_ptr<InspectorSession> Attach(
      scoped_refptr<content::DevToolsAgentHost> agent_host,
      MessageCallback on_message,
      base::OnceClosure on_closed);

  InspectorSession(const InspectorSession&) = delete;
  InspectorSession& operator=(const InspectorSession&) = delete;
  ~InspectorSession() override;

  void Send(std::string_view json);

 private:
  InspectorSession(MessageCallback on_message, base::OnceClosure on_closed);

  // content::DevToolsAgentHostClient:
  void DispatchProtocolMessage(content::DevToolsAgentHost* agent_host,
                               base::span<const uint8_t> message) override;
  void AgentHostClosed(content::DevToolsAgentHost* agent_host) override;

  // Null once the session has ended.
  scoped_refptr<content::DevToolsAgentHost> agent_host_;
  MessageCallback on_message_;
  base::OnceClosure on_closed_;
};

}  // namespace browsish

#endif  // CHROME_BROWSER_BROWSISH_BROWSISH_INSPECTOR_SESSION_H_
