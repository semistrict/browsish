#include "chrome/browser/browsish/browsish_site_lock.h"

#include <algorithm>
#include <memory>
#include <string_view>
#include <utility>

#include "base/logging.h"
#include "base/strings/string_util.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/navigation_throttle.h"
#include "content/public/browser/navigation_throttle_registry.h"
#include "content/public/browser/web_contents.h"
#include "url/gurl.h"

namespace browsish {

namespace {

constexpr size_t kMaxTrackedOwnerNavIds = 16;

std::string NormalizeHostString(std::string_view raw_host) {
  while (!raw_host.empty() && raw_host.back() == '.') {
    raw_host.remove_suffix(1);
  }
  std::string lowered = base::ToLowerASCII(raw_host);
  if (lowered.size() > 4 && lowered.starts_with("www.") &&
      lowered.find('.', 4) != std::string::npos) {
    lowered.erase(0, 4);
  }
  return lowered;
}

class BrowsishSiteLockThrottle final : public content::NavigationThrottle {
 public:
  explicit BrowsishSiteLockThrottle(
      content::NavigationThrottleRegistry& registry)
      : content::NavigationThrottle(registry) {}
  BrowsishSiteLockThrottle(const BrowsishSiteLockThrottle&) = delete;
  BrowsishSiteLockThrottle& operator=(const BrowsishSiteLockThrottle&) = delete;
  ~BrowsishSiteLockThrottle() override = default;

  ThrottleCheckResult WillStartRequest() override { return CheckUrl(); }
  ThrottleCheckResult WillRedirectRequest() override { return CheckUrl(); }
  ThrottleCheckResult WillCommitWithoutUrlLoader() override {
    return CheckUrl();
  }

  const char* GetNameForLogging() override {
    return "BrowsishSiteLockThrottle";
  }

 private:
  ThrottleCheckResult CheckUrl() {
    content::NavigationHandle& handle = *navigation_handle();
    content::WebContents* wc = handle.GetWebContents();
    if (!wc) {
      return PROCEED;
    }
    BrowsishSiteLock* lock = BrowsishSiteLock::FromWebContents(wc);
    if (!lock || !lock->IsLocked()) {
      return PROCEED;
    }
    if (lock->IsOwnerNavigationAllowed(handle.GetNavigationId())) {
      return PROCEED;
    }
    const GURL& url = handle.GetURL();
    if (lock->Admits(url)) {
      return PROCEED;
    }
    LOG(INFO) << "[browsish] site-lock blocked main-frame navigation to "
              << url.spec();
    lock->NotifyBlocked(url);
    return CANCEL_AND_IGNORE;
  }
};

}  // namespace

std::optional<std::string> NormalizeSiteHost(const GURL& url) {
  if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS()) {
    return std::nullopt;
  }
  std::string normalized = NormalizeHostString(url.host());
  if (normalized.empty()) {
    return std::nullopt;
  }
  return normalized;
}

BrowsishSiteLock::ScopedOwnerNavigation::ScopedOwnerNavigation(
    BrowsishSiteLock* lock)
    : lock_(lock) {
  if (lock_) {
    ++lock_->owner_nav_depth_;
  }
}

BrowsishSiteLock::ScopedOwnerNavigation::ScopedOwnerNavigation(
    ScopedOwnerNavigation&& other) noexcept
    : lock_(std::exchange(other.lock_, nullptr)) {}

BrowsishSiteLock::ScopedOwnerNavigation&
BrowsishSiteLock::ScopedOwnerNavigation::operator=(
    ScopedOwnerNavigation&& other) noexcept {
  if (this != &other) {
    if (lock_) {
      --lock_->owner_nav_depth_;
    }
    lock_ = std::exchange(other.lock_, nullptr);
  }
  return *this;
}

BrowsishSiteLock::ScopedOwnerNavigation::~ScopedOwnerNavigation() {
  if (lock_) {
    --lock_->owner_nav_depth_;
  }
}

BrowsishSiteLock::BrowsishSiteLock(content::WebContents* contents)
    : content::WebContentsUserData<BrowsishSiteLock>(*contents) {}

BrowsishSiteLock::~BrowsishSiteLock() = default;

void BrowsishSiteLock::SetLockedSites(std::vector<std::string> sites) {
  locked_sites_.clear();
  locked_sites_.reserve(sites.size());
  for (const std::string& raw : sites) {
    std::string norm = NormalizeHostString(raw);
    if (!norm.empty() &&
        std::find(locked_sites_.begin(), locked_sites_.end(), norm) ==
            locked_sites_.end()) {
      locked_sites_.push_back(std::move(norm));
    }
  }
  if (locked_sites_.empty()) {
    owner_allowed_nav_ids_.clear();
  }
}

void BrowsishSiteLock::SetBlockedCallback(BlockedCallback cb) {
  on_blocked_ = std::move(cb);
}

bool BrowsishSiteLock::Admits(const GURL& url) const {
  if (locked_sites_.empty()) {
    return true;
  }
  std::optional<std::string> host = NormalizeSiteHost(url);
  if (!host) {
    return false;
  }
  return std::all_of(
      locked_sites_.begin(), locked_sites_.end(),
      [&](const std::string& locked) { return !locked.empty() && locked == *host; });
}

BrowsishSiteLock::ScopedOwnerNavigation
BrowsishSiteLock::EnterOwnerNavigation() {
  return ScopedOwnerNavigation(this);
}

void BrowsishSiteLock::AllowOwnerNavigationId(int64_t navigation_id) {
  if (IsOwnerNavigationAllowed(navigation_id)) {
    return;
  }
  if (owner_allowed_nav_ids_.size() >= kMaxTrackedOwnerNavIds) {
    owner_allowed_nav_ids_.erase(owner_allowed_nav_ids_.begin());
  }
  owner_allowed_nav_ids_.push_back(navigation_id);
}

bool BrowsishSiteLock::IsOwnerNavigationAllowed(int64_t navigation_id) const {
  return std::find(owner_allowed_nav_ids_.begin(), owner_allowed_nav_ids_.end(),
                   navigation_id) != owner_allowed_nav_ids_.end();
}

void BrowsishSiteLock::NotifyBlocked(const GURL& blocked_url) {
  if (on_blocked_) {
    on_blocked_.Run(blocked_url, locked_sites_);
  }
}

// static
void BrowsishSiteLock::MaybeAddNavigationThrottle(
    content::NavigationThrottleRegistry& registry) {
  content::NavigationHandle& handle = registry.GetNavigationHandle();
  if (!handle.IsInPrimaryMainFrame() && !handle.IsInPrerenderedMainFrame()) {
    return;
  }
  content::WebContents* wc = handle.GetWebContents();
  if (!wc) {
    return;
  }
  BrowsishSiteLock* lock = BrowsishSiteLock::FromWebContents(wc);
  if (!lock || !lock->IsLocked()) {
    return;
  }
  if (lock->owner_nav_depth_ > 0) {
    lock->AllowOwnerNavigationId(handle.GetNavigationId());
    return;
  }
  if (lock->IsOwnerNavigationAllowed(handle.GetNavigationId())) {
    return;
  }
  registry.AddThrottle(std::make_unique<BrowsishSiteLockThrottle>(registry));
}

// static
bool BrowsishSiteLock::ShouldBlockWindowCreation(content::WebContents* opener,
                                                 const GURL& target_url) {
  if (!opener) {
    return false;
  }
  BrowsishSiteLock* lock = BrowsishSiteLock::FromWebContents(opener);
  if (!lock || !lock->IsLocked()) {
    return false;
  }
  LOG(INFO) << "[browsish] site-lock blocked window creation to "
            << target_url.spec();
  lock->NotifyBlocked(target_url);
  return true;
}

// static
bool BrowsishSiteLock::ShouldBlockOpenURLFromTab(
    content::WebContents* source,
    const GURL& url,
    ui::mojom::WindowOpenDisposition disposition) {
  if (!source) {
    return false;
  }
  BrowsishSiteLock* lock = BrowsishSiteLock::FromWebContents(source);
  if (!lock || !lock->IsLocked()) {
    return false;
  }
  if (lock->owner_nav_depth_ > 0) {
    return false;
  }
  if (disposition != ui::mojom::WindowOpenDisposition::kCurrentTab ||
      !lock->Admits(url)) {
    LOG(INFO) << "[browsish] site-lock blocked OpenURLFromTab to "
              << url.spec();
    lock->NotifyBlocked(url);
    return true;
  }
  return false;
}

WEB_CONTENTS_USER_DATA_KEY_IMPL(BrowsishSiteLock);

}  // namespace browsish
