#pragma once

#include <cstdint>
#include <map>
#include <memory>
#include <string>
#include <unordered_map>

#include "base/functional/callback.h"
#include "base/values.h"
#include "content/public/browser/frame_tree_node_id.h"
#include "content/public/browser/url_loader_request_interceptor.h"
#include "url/gurl.h"

namespace content {
class WebContents;
}  // namespace content

namespace browsish {

struct SeedResult {
  bool ok = false;
  std::string error;
  uint64_t cookies = 0;
  uint64_t local_storage = 0;
  uint64_t session_storage = 0;
  uint64_t indexed_db_databases = 0;
};

// Coordinates native session seeding (cookies via CookieManager, plus
// localStorage / sessionStorage / IndexedDB via a short-lived synthetic local
// empty HTML document on the target origin with zero remote network requests).
class BrowsishSessionSeeder {
 public:
  using CompletionCallback = base::OnceCallback<void(SeedResult)>;

  BrowsishSessionSeeder();
  ~BrowsishSessionSeeder();

  BrowsishSessionSeeder(const BrowsishSessionSeeder&) = delete;
  BrowsishSessionSeeder& operator=(const BrowsishSessionSeeder&) = delete;

  // Starts seeding `payload` into `web_contents` and invokes `callback` on the
  // UI thread once all cookies and (if non-empty) localStorage/sessionStorage/
  // IndexedDB writes have committed. Does not perform the final navigation to
  // `payload.url` — the caller attaches DevTools/BVS and navigates with
  // `should_replace_current_entry = true` when `callback` fires.
  void StartSeed(uint64_t tab_id,
                 content::WebContents* web_contents,
                 base::DictValue payload,
                 CompletionCallback callback);

  // Cancels all in-flight seed jobs (e.g. during host Shutdown).
  void CancelAll();

  // Called from ChromeContentBrowserClient::WillCreateURLLoaderRequestInterceptors.
  // Returns a one-shot local interceptor only for a frame currently committing
  // its synthetic seed document.
  std::unique_ptr<content::URLLoaderRequestInterceptor>
  MaybeCreateSeedInterceptor(content::FrameTreeNodeId frame_tree_node_id);

 private:
  class SeedJob;

  void RegisterSeedUrl(content::FrameTreeNodeId frame_tree_node_id,
                       const GURL& seed_url);
  void UnregisterSeedUrl(content::FrameTreeNodeId frame_tree_node_id);
  void OnJobFinished(uint64_t job_id,
                     CompletionCallback callback,
                     SeedResult result);

  uint64_t next_job_id_ = 1;
  std::unordered_map<uint64_t, std::unique_ptr<SeedJob>> active_jobs_;
  std::map<content::FrameTreeNodeId, GURL> pending_seed_urls_;
};

}  // namespace browsish
