#include "chrome/browser/browsish/browsish_inspector_session.h"

#include <utility>

#include "base/memory/ptr_util.h"
#include "base/strings/string_view_util.h"
#include "content/public/browser/devtools_agent_host.h"

namespace browsish {

// static
std::unique_ptr<InspectorSession> InspectorSession::Attach(
    scoped_refptr<content::DevToolsAgentHost> agent_host,
    MessageCallback on_message,
    base::OnceClosure on_closed) {
  auto session = base::WrapUnique(
      new InspectorSession(std::move(on_message), std::move(on_closed)));
  if (!agent_host->AttachClient(session.get())) {
    return nullptr;
  }
  session->agent_host_ = std::move(agent_host);
  return session;
}

InspectorSession::InspectorSession(MessageCallback on_message,
                                   base::OnceClosure on_closed)
    : on_message_(std::move(on_message)), on_closed_(std::move(on_closed)) {}

InspectorSession::~InspectorSession() {
  if (agent_host_) {
    agent_host_->DetachClient(this);
  }
}

void InspectorSession::Send(std::string_view json) {
  if (agent_host_) {
    agent_host_->DispatchProtocolMessage(this, base::as_byte_span(json));
  }
}

void InspectorSession::DispatchProtocolMessage(
    content::DevToolsAgentHost* agent_host,
    base::span<const uint8_t> message) {
  on_message_.Run(base::as_string_view(message));
}

void InspectorSession::AgentHostClosed(content::DevToolsAgentHost* agent_host) {
  agent_host_ = nullptr;
  on_message_.Run(
      R"({"method":"Inspector.detached","params":{"reason":"target_closed"}})");
  // May delete `this`.
  std::move(on_closed_).Run();
}

}  // namespace browsish
