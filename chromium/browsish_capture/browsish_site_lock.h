#pragma once

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "content/public/browser/web_contents_user_data.h"
#include "ui/base/mojom/window_open_disposition.mojom-shared.h"

class GURL;

namespace content {
class NavigationThrottleRegistry;
class WebContents;
}  // namespace content

namespace browsish {

// Normalizes an http(s) URL to its exact host, lowercased, without trailing
// dots, and without a single leading "www." when another dot follows (so
// "www.example.com" and "example.com" match, while "docs.google.com" never
// matches "mail.google.com"). Returns std::nullopt for non-http(s) URLs.
std::optional<std::string> NormalizeSiteHost(const GURL& url);

// Per-WebContents site-lock policy enforced directly in Chrome's browser
// process via content::NavigationThrottle, CanCreateWindow, and OpenURLFromTab.
//
// While a tab has one or more site-locked read/write tab-link viewers attached,
// primary/prerendered main-frame navigations outside the locked host(s) are
// cancelled before request start, redirect, or URL-loader-less commit, and
// popup/new-tab openings from the tab are denied. Whole-browser owner
// navigations initiated through BrowsishChromeHost enter ScopedOwnerNavigation
// so the owner can still move their own tab off-site (triggering PageWithheld
// for guests).
class BrowsishSiteLock final
    : public content::WebContentsUserData<BrowsishSiteLock> {
 public:
  using BlockedCallback =
      base::RepeatingCallback<void(const GURL& blocked_url,
                                   const std::vector<std::string>& locked_sites)>;

  class ScopedOwnerNavigation {
   public:
    explicit ScopedOwnerNavigation(BrowsishSiteLock* lock);
    ScopedOwnerNavigation(const ScopedOwnerNavigation&) = delete;
    ScopedOwnerNavigation& operator=(const ScopedOwnerNavigation&) = delete;
    ScopedOwnerNavigation(ScopedOwnerNavigation&& other) noexcept;
    ScopedOwnerNavigation& operator=(ScopedOwnerNavigation&& other) noexcept;
    ~ScopedOwnerNavigation();

   private:
    raw_ptr<BrowsishSiteLock> lock_;
  };

  // Tracks the source WebContents across BrowserWebContentsDelegate::OpenURLFromTab
  // so tabs opened with rel="noopener" still inherit the opener's site lock and
  // report their opener_tab_id to Browsish for shared tab group membership.
  class ScopedPendingOpener {
   public:
    explicit ScopedPendingOpener(content::WebContents* source);
    ScopedPendingOpener(const ScopedPendingOpener&) = delete;
    ScopedPendingOpener& operator=(const ScopedPendingOpener&) = delete;
    ~ScopedPendingOpener();

   private:
    raw_ptr<content::WebContents> prev_;
  };

  static content::WebContents* CurrentOpenURLSource();

  // Synchronously copies an active site lock from `opener` onto a newly created
  // `child` WebContents before its first navigation or redirect can commit.
  static bool InheritFrom(content::WebContents* opener,
                          content::WebContents* child);

  ~BrowsishSiteLock() override;

  // Applies a locked-site snapshot if `gen` is zero or >= `last_applied_gen_`.
  // Returns true if the update was applied, false if ignored as stale.
  bool SetLockedSites(std::vector<std::string> sites, uint64_t gen = 0);
  void SetBlockedCallback(BlockedCallback cb);

  bool IsLocked() const { return !locked_sites_.empty(); }
  // True when a site lock is armed AND the tab's currently committed primary
  // main-frame URL is admitted by the lock. When the owner navigates a locked
  // tab off-site, guests are withheld (PageWithheld, all guest input dropped),
  // so native enforcement suspends until the tab returns to an admitted host.
  bool ShouldEnforceForCurrentPage() const;
  const std::vector<std::string>& locked_sites() const { return locked_sites_; }

  bool Admits(const GURL& url) const;

  ScopedOwnerNavigation EnterOwnerNavigation();
  void AllowOwnerNavigationId(int64_t navigation_id);
  bool IsOwnerNavigationAllowed(int64_t navigation_id) const;

  void NotifyBlocked(const GURL& blocked_url);

  // Hooks called by ChromeContentBrowserClient and BrowserWebContentsDelegate.
  static void MaybeAddNavigationThrottle(
      content::NavigationThrottleRegistry& registry);
  static bool ShouldBlockWindowCreation(content::WebContents* opener,
                                        const GURL& target_url);
  static bool ShouldBlockOpenURLFromTab(
      content::WebContents* source,
      const GURL& url,
      ui::mojom::WindowOpenDisposition disposition);

 private:
  explicit BrowsishSiteLock(content::WebContents* contents);
  friend content::WebContentsUserData<BrowsishSiteLock>;
  WEB_CONTENTS_USER_DATA_KEY_DECL();

  std::vector<std::string> locked_sites_;
  uint64_t last_applied_gen_ = 0;
  int owner_nav_depth_ = 0;
  std::vector<int64_t> owner_allowed_nav_ids_;
  BlockedCallback on_blocked_;
};

}  // namespace browsish
